//! Experimental UCP shopping routes. Pinned platform snapshots are never fetched.
use super::*;
use crate::doctor::ucp::{dated, secure};
use regex::Regex;
use std::sync::LazyLock;
use std::time::Duration;
mod catalog;
mod commerce;
mod wire;
pub use commerce::*;

pub const UCP_VERSION: &str = "2026-08-25";
const NS: &str = "dev.ucp.shopping";
static BUNDLE: LazyLock<Value> = LazyLock::new(|| {
    let value: Value =
        serde_json::from_str(include_str!("../ucp.schema.json")).expect("bundled shopping schema");
    assert_eq!(value["version"], UCP_VERSION);
    value
});
static PROVIDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$").unwrap());
fn config() -> GatewayError {
    GatewayError::internal("invalid UCP site, platform, merchant or resource configuration")
}
fn rows(x: &Value) -> &[Value] {
    x.as_array().map_or(&[], Vec::as_slice)
}
fn member(x: &Value, key: &str) -> bool {
    x.get(key).is_some()
}
fn bare(raw: &str) -> Option<String> {
    let site = Url::parse(raw).ok()?;
    let origin = site.origin().ascii_serialization();
    if raw != origin && raw != format!("{origin}/")
        || site.scheme() != "https"
            && !(site.scheme() == "http"
                && matches!(site.host_str(), Some("localhost" | "[::1]" | "127.0.0.1")))
    {
        return None;
    }
    Some(origin)
}

fn profile(site: Option<&str>, names: &[&str], handlers: Value) -> Value {
    let mut data = BUNDLE["profile"].clone();
    data["capabilities"] = json!({});
    for name in names {
        let key = format!("{NS}.{name}");
        data["capabilities"][&key] = BUNDLE["profile"]["capabilities"][&key].clone();
    }
    if let Some(site) = site {
        for s in data["services"][NS].as_array_mut().unwrap() {
            s["endpoint"] = json!(format!(
                "{site}/ucp{}",
                if s["transport"] == "mcp" { "/mcp" } else { "" }
            ));
        }
    }
    data["payment_handlers"] = handlers;
    json!({"ucp":data})
}
/// A detached, catalog-only platform supporting both bindings.
pub fn ucp_catalog_platform() -> Value {
    profile(None, &["catalog.search", "catalog.lookup"], json!({}))
}

fn pin(site: &str, platforms: Value) -> GatewayResult {
    let entries = platforms
        .as_object()
        .filter(|v| !v.is_empty())
        .ok_or_else(config)?;
    let mut pins = json!({});
    for (url, v) in entries {
        let root = url
            .strip_suffix("/.well-known/ucp")
            .and_then(bare)
            .ok_or_else(config)?;
        let d = &v["ucp"];
        if format!("{root}/.well-known/ucp") != *url
            || root.starts_with("http:") && !site.starts_with("http:")
            || !d["version"].is_string()
            || ["services", "capabilities", "payment_handlers"]
                .iter()
                .any(|k| !d[*k].is_object())
        {
            return Err(config());
        }
        pins[url] = d.clone()
    }
    Ok(pins)
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.encode_utf16().count() <= 256
        && !id
            .chars()
            .any(|c| c.is_whitespace() || c < ' ' || c == '\x7f')
}
fn handlers(raw: Value) -> GatewayResult {
    let mut ids = HashSet::new();
    let mut out = json!({});
    for (name, entries) in raw.as_object().ok_or_else(config)? {
        if !PROVIDER.is_match(name) || rows(entries).is_empty() {
            return Err(config());
        }
        let mut list = vec![];
        for h in rows(entries) {
            let id = str_field(h, "id");
            if !valid_id(id)
                || !ids.insert(id)
                || !dated(str_field(h, "version"))
                || ["schema", "spec"].iter().any(|k| {
                    !secure(&h[*k], Some(name), None) || str_field(h, k).contains(['?', '#'])
                })
            {
                return Err(config());
            }
            list.push(
                json!({"id":id,"version":h["version"],"schema":h["schema"],"spec":h["spec"]}),
            );
        }
        out[name] = Value::Array(list);
    }
    Ok(out)
}

#[derive(Clone, Debug)]
pub struct UcpError {
    status: u16,
    code: String,
    message: String,
}
impl std::fmt::Display for UcpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for UcpError {}
impl UcpError {
    /// Only pass intentional public errors. Use internal() for infrastructure errors.
    pub fn public(status: u16, code: &str, message: &str) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
        }
    }
    pub fn internal() -> Self {
        Self::public(500, "internal_error", "Internal error")
    }
    fn invalid(message: &str) -> Self {
        Self::public(400, "invalid_request", message)
    }
    fn bad() -> Self {
        Self::invalid("Invalid UCP request")
    }
    fn data(&self) -> Value {
        json!({"ucp":{"version":UCP_VERSION,"status":"error"},"messages":[{"type":"error","severity":"unrecoverable","code":self.code,"content":self.message}]})
    }
}
pub type UcpResult<T = Value> = Result<T, UcpError>;
pub type UcpCatalog =
    Arc<dyn Fn(Option<String>, CancellationToken) -> BoxFuture<'static, UcpResult> + Send + Sync>;
#[derive(Default)]
pub struct UcpAuth {
    pub required: bool,
    pub keys: Vec<ApiKey>,
    pub verify: Option<Authenticator>,
    pub authenticators: Vec<Authenticator>,
}
#[derive(Default)]
pub struct UcpOptions {
    pub site: String,
    pub platforms: Value,
    pub catalog: Option<UcpCatalog>,
    pub commerce: Option<UcpCommerce>,
    pub payment_handlers: Option<Value>,
    pub mcp_auth: UcpAuth,
}
struct Operation {
    name: String,
    cap: String,
    path: String,
    method: String,
    mutation: bool,
    field: Option<String>,
    schema: Value,
    pattern: Regex,
}
impl Operation {
    fn descriptor(&self) -> Value {
        let mut required = vec!["ucp-agent"];
        if self.mutation {
            required.push("idempotency-key")
        }
        let mut props = json!({"meta":{"type":"object","required":required,"properties":{
         "ucp-agent":{"type":"object","properties":{"profile":{"type":"string"}},"required":["profile"]},
         "idempotency-key":{"type":"string","format":"uuid"}
        }}});
        let mut input = vec!["meta"];
        if let Some(field) = &self.field {
            props[field] = self.schema.clone();
            input.push(field)
        }
        if self.path.contains("{id}") {
            props["id"] = json!({"type":"string","minLength":1,"maxLength":256});
            input.push("id")
        }
        json!({"name":self.name,"public":true,"description":format!("UCP shopping: {}. Supply the platform profile in meta.",self.name.replace('_'," ")),
    "inputSchema":{"type":"object","properties":props,"required":input,"additionalProperties":false},
    "annotations":{"readOnlyHint":!self.mutation,"idempotentHint":!self.mutation,"destructiveHint":self.mutation,"openWorldHint":true}})
    }
}

struct Engine {
    site: String,
    pins: Value,
    providers: Value,
    catalog: Option<UcpCatalog>,
    merchant: Option<commerce::Merchant>,
}
impl Engine {
    fn negotiate(&self, platform: &str, transport: &str, resource: &str) -> UcpResult {
        let pin = self.pins.get(platform).ok_or_else(|| {
            UcpError::public(403, "platform_unsupported", "Unrecognized UCP platform")
        })?;
        if pin["version"] != UCP_VERSION {
            return Err(UcpError::public(
                400,
                "version_unsupported",
                "Unsupported UCP version",
            ));
        }
        let supports = |k: &str, ns: &str| {
            rows(&pin[k][ns]).iter().any(|item| {
                item["version"] == UCP_VERSION
                    && (k != "services" || item["transport"] == transport)
                    && secure(&item["schema"], Some(ns), None)
                    && secure(&item["spec"], None, None)
            })
        };
        let cap = format!("{NS}.{resource}");
        if !supports("services", NS) || !supports("capabilities", &cap) {
            return Err(UcpError::public(
                400,
                "capabilities_incompatible",
                "No matching UCP binding or capability",
            ));
        }
        let mut out = json!({"version":UCP_VERSION,"status":"success","capabilities":{(cap):[{"version":UCP_VERSION}]}});
        if resource == "checkout" {
            let mut selected = json!({});
            for (name, entries) in self.providers.as_object().unwrap() {
                let matching = rows(entries)
                    .iter()
                    .filter(|h| {
                        rows(&pin["payment_handlers"][name]).iter().any(|p| {
                            valid_id(str_field(p, "id"))
                                && ["version", "schema", "spec"].iter().all(|k| p[*k] == h[*k])
                        })
                    })
                    .cloned()
                    .collect::<Vec<_>>();
                if !matching.is_empty() {
                    selected[name] = Value::Array(matching)
                }
            }
            out["payment_handlers"] = selected;
        }
        Ok(out)
    }
}

/// A dedicated Axum router. Install at the root with the normal application routes.
pub struct UcpGateway {
    engine: Arc<Engine>,
    operations: Vec<Arc<Operation>>,
    document: Value,
    mcp: Arc<AgentGateway>,
}
impl UcpGateway {
    pub fn new(options: UcpOptions) -> GatewayResult<Self> {
        let site = bare(&options.site).ok_or_else(config)?;
        let pins = pin(&site, options.platforms)?;
        if options.payment_handlers.is_some()
            && options
                .commerce
                .as_ref()
                .and_then(|c| c.checkout.as_ref())
                .is_none()
        {
            return Err(config());
        }
        let providers = handlers(options.payment_handlers.unwrap_or_else(|| json!({})))?;
        let merchant = options.commerce.map(commerce::Merchant::new).transpose()?;
        let engine = Arc::new(Engine {
            site: site.clone(),
            pins,
            providers,
            catalog: options.catalog,
            merchant,
        });
        let a = options.mcp_auth;
        let mut mcp = AgentGateway::new(Options {
            base_path: "/ucp".into(),
            server_name: "agentgate".into(),
            keys: a.keys,
            required: a.required,
            authenticators: a.authenticators,
            verify: a.verify,
            disabled: vec!["aiCatalog".into(), "a2a".into(), "llmsTxt".into()],
            instructions: format!(
                "Use the pinned UCP version {UCP_VERSION}. See {site}/.well-known/ucp."
            ),
            validator: Some(Arc::new(|s, v, out| {
                schema::validate(s, v, out).map_err(|_| "Invalid UCP arguments".into())
            })),
            ..Options::site("UCP shopping", &site)
        })?;
        let mut operations = vec![];
        for item in rows(&BUNDLE["operations"]) {
            let cap = str_field(item, "capability");
            let name = str_field(item, "name");
            if !(engine.catalog.is_some() && cap.starts_with("catalog.")
                || engine
                    .merchant
                    .as_ref()
                    .is_some_and(|m| m.callbacks.contains_key(name)))
            {
                continue;
            }
            let path = str_field(item, "path");
            let op = Arc::new(Operation {
                name: name.into(),
                cap: cap.into(),
                method: str_field(item, "method").into(),
                path: path.into(),
                field: item["body"].as_str().map(str::to_owned),
                mutation: item["mutation"] == true,
                schema: if name == "create_checkout"
                    && !engine
                        .merchant
                        .as_ref()
                        .unwrap()
                        .callbacks
                        .contains_key("create_cart")
                {
                    BUNDLE["noCart"].clone()
                } else {
                    item["schema"].clone()
                },
                pattern: Regex::new(&format!("^/ucp{}$", path.replace("{id}", "([^/]+)")))
                    .map_err(|_| config())?,
            });
            operations.push(op.clone());
            let shared = engine.clone();
            mcp.tool(op.descriptor(), move |args, call| {
                let (engine, op) = (shared.clone(), op.clone());
                async move {
                    let reply = AssertUnwindSafe(engine.tool(&op, args, call))
                        .catch_unwind()
                        .await
                        .unwrap_or_else(|_| Err(UcpError::internal()));
                    Ok(match reply {
                        Ok(data) => data,
                        Err(e) if e.status == 200 => e.data(),
                        Err(e) => json!({
                            "content": [],
                            "error": {"code": if e.status >= 500 { -32603 } else { -32602 },
                                      "message": e.message, "data": e.data()}
                        }),
                    })
                }
            })?;
        }
        if operations.is_empty() {
            return Err(config());
        }
        let document = profile(
            Some(&site),
            &operations
                .iter()
                .map(|op| op.cap.as_str())
                .collect::<Vec<_>>(),
            engine.providers.clone(),
        );
        Ok(Self {
            engine,
            operations,
            document,
            mcp: Arc::new(mcp),
        })
    }
    pub fn router(self) -> Router {
        Router::new()
            .fallback(|State(g): State<Arc<Self>>, r: Request| async move { g.handle(r).await })
            .with_state(Arc::new(self))
    }
}
pub fn create_ucp_gateway(options: UcpOptions) -> GatewayResult<UcpGateway> {
    UcpGateway::new(options)
}
