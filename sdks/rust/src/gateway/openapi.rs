//! Import a reviewed OpenAPI document without fetching external schemas.
use super::{Call, GatewayError, GatewayResult, ImportedTool, guides::clean_metadata, handler};
use crate::operations::stable_stringify;
use futures_util::future::BoxFuture;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
};
use url::Url;

#[derive(Clone)]
pub struct Operation {
    pub method: String,
    pub path: String,
    pub operation_id: Option<String>,
}
pub type Decision<T> = Arc<dyn Fn(&Operation) -> T + Send + Sync>;
pub type Credential = Arc<dyn Fn() -> BoxFuture<'static, GatewayResult<String>> + Send + Sync>;

#[derive(Clone, Default)]
pub struct OpenApiOptions {
    pub base_url: Option<String>,
    pub filter: Option<Decision<bool>>,
    pub name: Option<Decision<String>>,
    pub headers: Option<Decision<HashMap<String, String>>>,
    pub upstream_auth: Option<Credential>,
    pub auth_header: Option<String>,
    pub include_sensitive_headers: bool,
    pub require_approval: Option<Decision<bool>>,
    pub scopes: Option<Decision<Vec<String>>>,
    pub public: Option<Decision<bool>>,
    /// A supplied client is trusted to enforce redirects and omit ambient credentials.
    pub client: Option<reqwest::Client>,
    /// Optional request transport. Receives a fully composed request after
    /// filtering, parameter checks and credential injection. Enforce an origin
    /// allowlist, limits and a no-redirect policy before returning an MCP result.
    pub transport: Option<OperationTransport>,
}
pub type OperationTransport =
    Arc<dyn Fn(reqwest::Request) -> BoxFuture<'static, GatewayResult> + Send + Sync>;
static SLUG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9-]+").unwrap());
static BAD_SEGMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[/\\\x00-\x1f\x7f]|%[a-fA-F0-9]{2}").unwrap());

fn err(message: &str) -> GatewayError {
    GatewayError::internal(message)
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn inline(v: &Value, doc: &Value) -> GatewayResult {
    fn visit(
        v: &Value,
        doc: &Value,
        depth: usize,
        left: &mut usize,
        stack: &mut HashSet<String>,
    ) -> GatewayResult {
        if depth > 64 || *left == 0 {
            return Err(err("OpenAPI reference expansion exceeds the import limit"));
        }
        *left -= 1;
        match v {
            Value::Array(a) => Ok(Value::Array(
                a.iter()
                    .map(|x| visit(x, doc, depth + 1, left, stack))
                    .collect::<GatewayResult<_>>()?,
            )),
            Value::Object(o) => {
                if let Some(pointer) = v["$ref"]
                    .as_str()
                    .and_then(|r| r.strip_prefix('#'))
                    .filter(|r| r.starts_with('/'))
                {
                    if !stack.insert(pointer.into()) {
                        return Ok(json!({}));
                    }
                    let result = if let Some(target) = doc.pointer(pointer) {
                        let mut merged = target
                            .as_object()
                            .ok_or_else(|| err("Unsupported parameter reference"))?
                            .clone();
                        for (k, x) in o {
                            if k != "$ref" {
                                merged.insert(k.clone(), x.clone());
                            }
                        }
                        visit(&Value::Object(merged), doc, depth + 1, left, stack)?
                    } else {
                        v.clone()
                    };
                    stack.remove(pointer);
                    return Ok(result);
                }
                let mut out = Map::new();
                for (key, x) in o {
                    out.insert(key.clone(), visit(x, doc, depth + 1, left, stack)?);
                }
                Ok(Value::Object(out))
            }
            _ => Ok(v.clone()),
        }
    }
    let mut left = 100000;
    visit(v, doc, 0, &mut left, &mut HashSet::new())
}
fn normalize(value: &mut Value, legacy: bool) -> GatewayResult<()> {
    let Some(schema) = value.as_object_mut() else {
        return Ok(());
    };
    for (key, limit) in [("title", 256), ("description", 2048)] {
        if let Some(Value::String(s)) = schema.remove(key) {
            schema.insert(key.into(), clean_metadata(&s, limit).into());
        }
    }
    if legacy {
        if schema.remove("nullable") == Some(Value::Bool(true))
            && let Some(s) = schema
                .get("type")
                .and_then(Value::as_str)
                .filter(|s| *s != "null")
        {
            schema.insert("type".into(), json!([s, "null"]));
        }
        for (k, x) in [
            ("minimum", "exclusiveMinimum"),
            ("maximum", "exclusiveMaximum"),
        ] {
            match schema.get(x).and_then(Value::as_bool) {
                Some(false) => {
                    schema.remove(x);
                }
                Some(true) => {
                    let bound = schema
                        .remove(k)
                        .filter(Value::is_number)
                        .ok_or_else(|| err("Exclusive bounds require a number"))?;
                    schema.insert(x.into(), bound);
                }
                None => {}
            }
        }
    }
    if let Some(Value::Object(props)) = schema.get_mut("properties") {
        for v in props.values_mut() {
            normalize(v, legacy)?;
        }
    }
    for key in ["items", "additionalProperties", "not"] {
        if let Some(v) = schema.get_mut(key) {
            normalize(v, legacy)?
        }
    }
    for key in ["oneOf", "anyOf", "allOf"] {
        if let Some(Value::Array(a)) = schema.get_mut(key) {
            for v in a {
                normalize(v, legacy)?
            }
        }
    }
    Ok(())
}

fn kind(s: &Value, name: &str) -> bool {
    s["type"] == name || array(&s["type"]).iter().any(|v| v == name)
}
fn check(p: &Value) -> GatewayResult<()> {
    let q = p["in"] == "query";
    let schema = &p["schema"];
    let items = &schema["items"];
    if p.get("content").is_some()
        || p.get("style")
            .is_some_and(|s| s != if q { "form" } else { "simple" })
        || p.get("explode").is_some_and(|x| !x.is_boolean())
        || p.get("allowReserved").is_some_and(|x| x != false)
        || kind(schema, "object")
        || kind(schema, "array")
            && (!q || p["explode"] == false || kind(items, "array") || kind(items, "object"))
    {
        return Err(err("Use scalar parameters or exploded form query arrays"));
    }
    Ok(())
}

fn parameters(doc: &Value, path: &Value, op: &Value, sensitive: bool) -> GatewayResult<Vec<Value>> {
    let mut seen = HashMap::new();
    let mut params = vec![];
    for raw in array(&path["parameters"])
        .iter()
        .chain(array(&op["parameters"]))
    {
        let item = inline(raw, doc)?;
        let Some(name) = item["name"].as_str() else {
            continue;
        };
        let loc = item["in"].as_str().unwrap_or("");
        let key = if loc == "header" {
            name.to_ascii_lowercase()
        } else {
            name.to_owned()
        };
        if loc == "cookie"
            || loc == "header"
                && !sensitive
                && matches!(
                    key.as_str(),
                    "authorization" | "proxy-authorization" | "cookie" | "set-cookie"
                )
        {
            continue;
        }
        if let Some(&i) = seen.get(&(loc.to_owned(), key.clone())) {
            params[i] = item
        } else {
            seen.insert((loc.to_owned(), key), params.len());
            params.push(item)
        }
    }
    Ok(params)
}
fn schema(doc: &Value, op: &Value, params: &[Value], legacy: bool) -> GatewayResult<(Value, bool)> {
    let mut props = Map::new();
    let mut required = vec![];
    for p in params {
        check(p)?;
        let name = p["name"]
            .as_str()
            .ok_or_else(|| err("Missing parameter name"))?;
        let mut input = p
            .get("schema")
            .cloned()
            .unwrap_or_else(|| json!({"type":"string"}));
        if !input.is_object() {
            return Err(err("Unsupported parameter schema"));
        }
        if p["description"].as_str().is_some_and(|s| !s.is_empty()) {
            input["description"] = p["description"].clone()
        }
        if p["required"] == true || p["in"] == "path" {
            required.push(name)
        }
        props.insert(name.to_owned(), input);
    }
    let b = inline(&op["requestBody"], doc)?;
    let media = b["content"]
        .as_object()
        .and_then(|m| m.get("application/json").or_else(|| m.values().next()));
    if let Some(m) = media {
        props.insert(
            "body".into(),
            m.get("schema")
                .cloned()
                .unwrap_or_else(|| json!({"type":"object"})),
        );
        if b["required"] == true {
            required.push("body")
        }
    }
    let mut schema = json!({"type":"object","properties":props});
    if !required.is_empty() {
        schema["required"] = json!(required)
    }
    normalize(&mut schema, legacy)?;
    Ok((schema, media.is_some()))
}

struct Route {
    path: String,
    parts: Vec<String>,
    methods: HashSet<String>,
}
fn parts(path: &str) -> GatewayResult<Vec<String>> {
    path.split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            if s.match_indices('%').any(|(i, _)| {
                !s.get(i + 1..i + 3)
                    .is_some_and(|v| v.bytes().all(|b| b.is_ascii_hexdigit()))
            }) {
                return Err(err("Invalid path encoding"));
            }
            percent_encoding::percent_decode_str(s)
                .decode_utf8()
                .map(|v| v.to_lowercase())
                .map_err(|_| err("Invalid path encoding"))
        })
        .collect()
}
fn fits(p: &str, s: &str) -> bool {
    if let Some((prefix, _)) = p.split_once('{') {
        s.starts_with(prefix) && s.ends_with(p.rsplit('}').next().unwrap_or(""))
    } else {
        p == s
    }
}
fn scalar(v: &Value) -> GatewayResult<String> {
    match v {
        Value::String(s) => Ok(s.clone()),
        Value::Number(_) | Value::Bool(_) => Ok(stable_stringify(v)),
        _ => Err(err("Unsupported parameter value")),
    }
}
fn segment(s: &str) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~!'()*".contains(&b) {
            out.push(char::from(b))
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}
struct Dispatch {
    root: String,
    options: OpenApiOptions,
    client: reqwest::Client,
    operation: Operation,
    routes: Arc<Vec<Route>>,
    parameters: Vec<Value>,
    body: bool,
}
impl Dispatch {
    fn resolve(&self, args: &Value) -> GatewayResult<(String, HashMap<String, String>)> {
        let op = &self.operation;
        let mut path = op.path.clone();
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        let mut headers = HashMap::new();
        for p in &self.parameters {
            let key = p["name"]
                .as_str()
                .ok_or_else(|| err("Missing parameter name"))?;
            let v = &args[key];
            if v.is_null() {
                continue;
            }
            if let Some(list) = v
                .as_array()
                .filter(|_| p["in"] == "query" && p["explode"] != false)
            {
                for x in list {
                    query.append_pair(key, &scalar(x)?);
                }
                continue;
            }
            let s = scalar(v)?;
            match p["in"].as_str() {
                Some("path") => {
                    if matches!(s.as_str(), "" | "." | "..") || BAD_SEGMENT.is_match(&s) {
                        return Err(err("Expected one unencoded path segment"));
                    }
                    path = path.replacen(&format!("{{{key}}}"), &segment(&s), 1)
                }
                Some("query") => {
                    query.append_pair(key, &s);
                }
                Some("header") => {
                    headers.insert(key.to_ascii_lowercase(), s);
                }
                _ => {}
            }
        }
        if path.contains('{') {
            return Err(err("Unresolved path variable"));
        }
        let segments = parts(&path)?;
        for other in self.routes.iter() {
            if other.path == op.path
                || other.parts.len() != segments.len()
                || !other.methods.contains(&op.method) && !other.methods.contains("$ref")
                || other.path.contains('{') && !op.path.contains('{')
            {
                continue;
            }
            if other.parts.iter().zip(&segments).all(|(p, s)| fits(p, s)) {
                return Err(err("Ambiguous OpenAPI operation"));
            }
        }
        let q = query.finish();
        if !q.is_empty() {
            path.push('?');
            path.push_str(&q)
        }
        Ok((path, headers))
    }

    async fn execute(&self, args: Value) -> GatewayResult {
        let (path, mut headers) = self.resolve(&args)?;
        let root =
            Url::parse(&self.root).map_err(|_| err("Configure a fixed upstream HTTP URL"))?;
        if !matches!(root.scheme(), "http" | "https")
            || !root.username().is_empty()
            || root.password().is_some()
            || root.query().is_some()
            || root.fragment().is_some()
        {
            return Err(err("Configure a fixed upstream HTTP URL"));
        }
        let o = &self.options;
        if let Some(configured) = &o.headers {
            for (k, v) in configured(&self.operation) {
                headers.insert(k.to_ascii_lowercase(), v);
            }
        }
        if let Some(auth) = &o.upstream_auth {
            headers.insert(
                o.auth_header
                    .as_deref()
                    .unwrap_or("authorization")
                    .to_ascii_lowercase(),
                auth().await?,
            );
        }
        let method = self
            .operation
            .method
            .to_ascii_uppercase()
            .parse()
            .map_err(|_| err("Unknown method"))?;
        let mut request = self.client.request(method, format!("{}{path}", self.root));
        if self.body
            && let Some(body) = args.get("body")
        {
            headers
                .entry("content-type".into())
                .or_insert_with(|| "application/json".into());
            request = request.body(
                body.as_str()
                    .map_or_else(|| body.to_string(), str::to_owned),
            );
        }
        for (k, v) in headers {
            request = request.header(k, v)
        }
        if let Some(send) = &o.transport {
            return send(
                request
                    .build()
                    .map_err(|_| err("Invalid upstream request"))?,
            )
            .await;
        }
        let res = request
            .send()
            .await
            .map_err(|_| err("Upstream request failed"))?;
        let status = res.status();
        if status.is_redirection() {
            return Err(err("Unexpected redirect"));
        }
        let mut text = res
            .text()
            .await
            .map_err(|_| err("Upstream response interrupted"))?;
        if !status.is_success() {
            text = format!(
                "HTTP {} {}\n\n{text}",
                status.as_u16(),
                status.canonical_reason().unwrap_or("")
            )
        }
        let mut out = json!({"content":[{"type":"text","text":text}]});
        if !status.is_success() {
            out["isError"] = true.into()
        }
        Ok(out)
    }
}

/// Import raw text with a host-provided JSON or YAML parser.
pub fn import_text(
    source: &str,
    parse: impl FnOnce(&str) -> GatewayResult,
    options: OpenApiOptions,
) -> GatewayResult<Vec<ImportedTool>> {
    import_openapi_tools(&parse(source)?, options)
}

/// Compile methods and attach host policy before registering any tool.
pub fn import_openapi_tools(
    doc: &Value,
    options: OpenApiOptions,
) -> GatewayResult<Vec<ImportedTool>> {
    if !doc.is_object() {
        return Err(err("Expected an OpenAPI document"));
    }
    let version = doc["openapi"].as_str().unwrap_or("");
    let legacy = version == "3.0" || version.starts_with("3.0.");
    let root = options
        .base_url
        .as_deref()
        .or_else(|| doc["servers"][0]["url"].as_str())
        .unwrap_or("")
        .trim_end_matches('/')
        .to_owned();
    let client = if let Some(c) = options.client.clone() {
        c
    } else {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|_| err("Cannot build HTTP client"))?
    };
    let mut routes = vec![];
    for (path, item) in doc["paths"].as_object().into_iter().flatten() {
        if path.starts_with('/')
            && let Some(methods) = item.as_object()
        {
            routes.push(Route {
                path: path.clone(),
                parts: parts(path)?,
                methods: methods.keys().cloned().collect(),
            })
        }
    }
    let routes = Arc::new(routes);
    let mut names = HashSet::new();
    let mut tools = vec![];
    for route in routes.iter() {
        let item = &doc["paths"][&route.path];
        for method in ["get", "post", "put", "patch", "delete"] {
            let op = &item[method];
            if !op.is_object() {
                continue;
            }
            let source = Operation {
                method: method.into(),
                path: route.path.clone(),
                operation_id: op["operationId"].as_str().map(str::to_owned),
            };
            if options.filter.as_ref().is_some_and(|f| !f(&source)) {
                continue;
            }
            let raw = options
                .name
                .as_ref()
                .map(|f| f(&source))
                .or_else(|| source.operation_id.clone())
                .unwrap_or_else(|| format!("{method}_{}", source.path));
            let mut name = SLUG.replace_all(&raw, "_").trim_matches('_').to_owned();
            name.truncate(64);
            if name.is_empty() {
                name = "tool".into()
            }
            if !names.insert(name.clone()) {
                return Err(err("Duplicate imported tool name"));
            }
            let parameters = parameters(doc, item, op, options.include_sensitive_headers)?;
            let (input, body) = schema(doc, op, &parameters, legacy)?;
            let fallback = format!("{} {}", method.to_ascii_uppercase(), source.path);
            let description = clean_metadata(
                op["summary"]
                    .as_str()
                    .or_else(|| op["description"].as_str())
                    .unwrap_or(&fallback),
                2048,
            );
            let mut descriptor = json!({"name":name,"description":description,"inputSchema":input});
            let scopes = options
                .scopes
                .as_ref()
                .map(|f| f(&source))
                .unwrap_or_default();
            if !scopes.is_empty() {
                descriptor["scopes"] = json!(scopes)
            } else if options.public.as_ref().is_some_and(|f| f(&source)) {
                descriptor["public"] = true.into()
            }
            if options
                .require_approval
                .as_ref()
                .is_some_and(|f| f(&source))
            {
                descriptor["requiresApproval"] = true.into()
            }
            let dispatch = Arc::new(Dispatch {
                root: root.clone(),
                client: client.clone(),
                options: options.clone(),
                operation: source,
                routes: routes.clone(),
                parameters,
                body,
            });
            tools.push(ImportedTool{descriptor,handler:handler(move|args,call:Call|{
 let d=dispatch.clone();
 async move{tokio::select!{result=d.execute(args)=>result,()=call.cancellation.cancelled()=>Err(err("Cancelled"))}}
 })});
        }
    }
    Ok(tools)
}
