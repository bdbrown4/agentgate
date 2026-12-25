//! Operator-controlled remote MCP and A2A imports. Validate the complete
//! configuration before reading credentials or making discovery requests.
use super::guides::clean_metadata;
use super::*;
use crate::state::{MemoryStore, SharedStore};
use regex::Regex;
use reqwest::Client;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Mutex,
    time::Duration,
};
mod agents;
mod http;
mod inventory;
mod params;
mod tools;
pub use inventory::{FederationInventory, compare_federation_inventories};

pub type ServiceHeaders =
    Arc<dyn Fn() -> BoxFuture<'static, GatewayResult<HeaderMap>> + Send + Sync>;
pub type ServiceTransport = Arc<
    dyn Fn(reqwest::Request) -> BoxFuture<'static, GatewayResult<reqwest::Response>> + Send + Sync,
>;
pub type LiveSwitch = Arc<dyn Fn() -> BoxFuture<'static, GatewayResult<bool>> + Send + Sync>;

/// Operator JSON plus trusted service callbacks. Never construct this from a caller's request.
#[derive(Clone, Default)]
pub struct FederationSource {
    pub config: Value,
    pub headers: Option<ServiceHeaders>,
    pub transport: Option<ServiceTransport>,
}
impl FederationSource {
    pub fn new(config: Value) -> Self {
        Self {
            config,
            ..Self::default()
        }
    }
}

#[derive(Clone, Default)]
pub struct FederationControls {
    /// Some(empty) rejects all hosts. Some(origins) always uses DNS-pinned public HTTPS.
    pub allowed_origins: Option<Vec<String>>,
    pub enabled: Option<bool>,
    pub check: Option<LiveSwitch>,
    pub on_event: Option<Audit>,
}
#[derive(Default, Clone)]
pub struct FederationOptions {
    pub mcp: Vec<FederationSource>,
    pub a2a: Vec<FederationSource>,
    pub controls: FederationControls,
    pub inventory: Option<FederationInventory>,
    pub store: Option<SharedStore>,
}
struct Peer {
    source: FederationSource,
    controls: FederationControls,
    namespace: String,
    url: Url,
    card: Option<Url>,
    protocol: &'static str,
    version: String,
    scopes: Vec<String>,
    limit: Duration,
    record: Option<(FederationInventory, usize)>,
}
type Peers = Vec<Arc<Peer>>;
fn invalid() -> GatewayError {
    GatewayError::internal("Invalid federation configuration or peer contract")
}
fn check(ok: bool) -> GatewayResult<()> {
    ok.then_some(()).ok_or_else(invalid)
}
fn endpoint(value: &str, loopback: bool) -> GatewayResult<Url> {
    check(
        !value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\\' | '#')),
    )?;
    let url = Url::parse(value).map_err(|_| invalid())?;
    let host = url.host_str().ok_or_else(invalid)?;
    check(
        !host.contains(['%', '*'])
            && url.password().is_none()
            && url.username().is_empty()
            && (url.scheme() == "https"
                || loopback
                    && url.scheme() == "http"
                    && matches!(host, "localhost" | "127.0.0.1" | "[::1]")),
    )?;
    Ok(url)
}

fn origins(c: &FederationControls) -> GatewayResult<Option<HashSet<url::Origin>>> {
    check(c.enabled.is_none() || c.check.is_none())?;
    let Some(values) = &c.allowed_origins else {
        return Ok(None);
    };
    let exact = Regex::new(r"(?i)^https://[^/?#@\\*\s]+/?$").unwrap();
    let mut result = HashSet::new();
    for raw in values {
        check(exact.is_match(raw))?;
        let target = endpoint(raw, false)?;
        check(match target.host() {
            Some(url::Host::Ipv4(ip)) => crate::public_https::allowed(ip.into()),
            Some(url::Host::Ipv6(ip)) => crate::public_https::allowed(ip.into()),
            Some(url::Host::Domain(_)) => true,
            None => false,
        })?;
        result.insert(target.origin());
    }
    Ok(Some(result))
}
fn access(opts: &Options, p: &Value) -> GatewayResult<Vec<String>> {
    check(
        p.is_object()
            && p.get("public").is_none_or(Value::is_boolean)
            && (p["public"] == true) != p.get("scopes").is_some(),
    )?;
    if p["public"] == true {
        return Ok(vec![]);
    }
    let scopes = p["scopes"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|v| v.as_str().unwrap_or_default().to_string())
        .collect::<Vec<_>>();
    check(
        !scopes.is_empty()
            && valid_scopes(&scopes)
            && (!opts.keys.is_empty()
                || !opts.authenticators.is_empty()
                || opts.oauth.is_some()
                || opts.verify.is_some()),
    )?;
    Ok(scopes)
}
fn hint(key: &str) -> bool {
    matches!(
        key,
        "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint"
    )
}
fn prepare(o: &Options, f: &FederationOptions) -> GatewayResult<Peers> {
    let allowed = origins(&f.controls)?;
    let names = Regex::new("^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$").unwrap();
    let tool_name = Regex::new("^[A-Za-z0-9_.-]+$").unwrap();
    let mut seen = HashSet::new();
    let mut skills = o
        .a2a
        .skills
        .iter()
        .map(|v| str_field(v, "id").to_string())
        .collect::<HashSet<_>>();
    let mut result = vec![];
    for (protocol, items) in [("mcp", &f.mcp), ("a2a", &f.a2a)] {
        check(items.is_empty() || !o.disabled.iter().any(|v| v == protocol))?;
        for source in items {
            let raw = &source.config;
            let ns = str_field(raw, "namespace");
            check(names.is_match(ns) && !ns.contains("__") && seen.insert((protocol, ns)))?;
            let local = raw["allowLoopback"] == true;
            let url = endpoint(str_field(raw, "url"), local)?;
            check(allowed.as_ref().is_none_or(|origins| {
                origins.contains(&url.origin()) && !local && source.transport.is_none()
            }))?;
            let timeout = raw
                .get("timeoutMs")
                .map_or(Some(10000), Value::as_u64)
                .filter(|v| (1..=2147483647).contains(v))
                .ok_or_else(invalid)?;
            let mut card = None;
            let mut scopes = vec![];
            let version = if protocol == "mcp" {
                let tools = raw["tools"]
                    .as_object()
                    .filter(|t| !t.is_empty())
                    .ok_or_else(invalid)?;
                for (name, policy) in tools {
                    check(tool_name.is_match(name) && ns.len() + 2 + name.len() <= 128)?;
                    access(o, policy)?;
                    check(
                        policy.get("requiresApproval").is_none_or(Value::is_boolean)
                            && (policy["requiresApproval"] != true || o.approvals.is_some()),
                    )?;
                    if let Some(hints) = policy.get("annotations") {
                        for (k, v) in hints.as_object().ok_or_else(invalid)? {
                            check(if k == "title" {
                                v.is_string()
                            } else {
                                hint(k) && v.is_boolean()
                            })?;
                        }
                    }
                }
                let version = raw
                    .get("protocolVersion")
                    .map_or(Some("2025-11-25"), Value::as_str)
                    .ok_or_else(invalid)?;
                check(matches!(version, CURRENT | "2025-11-25"))?;
                version
            } else {
                scopes = access(o, raw)?;
                for key in raw["skills"]
                    .as_array()
                    .filter(|v| !v.is_empty())
                    .ok_or_else(invalid)?
                {
                    let name = key.as_str().ok_or_else(invalid)?;
                    check(!name.trim().is_empty() && skills.insert(format!("{ns}__{name}")))?;
                }
                let path = raw
                    .get("cardUrl")
                    .map_or(Some("/.well-known/agent-card.json"), Value::as_str)
                    .ok_or_else(invalid)?;
                check(!path.chars().any(|v| v.is_whitespace() || v == '\\'))?;
                let resolved = endpoint(url.join(path).map_err(|_| invalid())?.as_str(), local)?;
                check(resolved.origin() == url.origin())?;
                card = Some(resolved);
                let version = raw
                    .get("version")
                    .map_or(Some("0.3"), Value::as_str)
                    .ok_or_else(invalid)?;
                check(matches!(version, "0.3" | "1.0"))?;
                version
            };
            result.push(Arc::new(Peer {
                source: source.clone(),
                controls: f.controls.clone(),
                namespace: ns.into(),
                url,
                card,
                protocol,
                version: version.into(),
                scopes,
                limit: Duration::from_millis(timeout),
                record: f.inventory.clone().map(|i| (i, result.len())),
            }));
        }
    }
    Ok(result)
}

/// Validate the private plan without contacting a peer or consulting host callbacks.
pub fn plan_federation(o: &Options, f: &FederationOptions, review: &Value) -> GatewayResult {
    let sources = prepare(o, f)?;
    let recorder = FederationInventory::new(review)?;
    recorder.begin(o, &sources)?;
    recorder.plan()
}

/// Discover an immutable selection and mount only approved tools and routes.
pub async fn create_federated_gateway(
    mut o: Options,
    f: FederationOptions,
) -> GatewayResult<AgentGateway> {
    let sources = prepare(&o, &f)?;
    if let Some(i) = &f.inventory {
        i.begin(&o, &sources)?
    }
    let mut status = "failed";
    let result = async {
        if sources.is_empty() || !http::start(&sources).await {
            let local = AgentGateway::new(o)?;
            status = if sources.is_empty() {
                "ready"
            } else {
                "disabled"
            };
            return Ok(local);
        }
        let discoveries = futures_util::future::join_all(sources.iter().map(|p| async move {
            let found = if p.protocol == "mcp" {
                p.tools().await.map(|v| (v, vec![]))
            } else {
                p.skills().await.map(|v| (vec![], v))
            };
            found.map_err(|_| {
                p.update(json!({"status":"failed"}));
                GatewayError::internal(format!("Federation discovery failed for {}", p.namespace))
            })
        }))
        .await
        .into_iter()
        .collect::<GatewayResult<Vec<_>>>()?;
        let mut routes = HashMap::new();
        let mut tools = vec![];
        for (p, (entries, skills)) in sources.into_iter().zip(discoveries) {
            for skill in skills {
                routes.insert(str_field(&skill, "id").to_string(), p.clone());
                if p.scopes.is_empty() {
                    o.a2a.skills.push(skill);
                }
            }
            if !entries.is_empty() {
                tools.push((p.namespace.clone(), entries))
            }
        }
        let delegated = !routes.is_empty();
        if delegated {
            agents::install(
                &mut o.a2a,
                routes,
                f.store.unwrap_or_else(|| Arc::new(MemoryStore::new())),
            )
        }
        let mut g = AgentGateway::new(o)?;
        g.agent.delegated = delegated;
        for (ns, items) in tools {
            g.use_named(&format!("federation:{ns}"), "", |api| {
                for t in items {
                    api.imported(t)?
                }
                Ok(())
            })?;
        }
        status = "ready";
        Ok(g)
    }
    .await;
    if let Some(inv) = f.inventory {
        inv.finish(status)
    }
    result
}
