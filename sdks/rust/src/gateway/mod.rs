//! In-process AgentGate over Axum. Registration consumes no ambient credentials.
//! Mount routes during setup. [AgentGateway::use_named] can publish validated entries later.
mod plugins;
pub use plugins::{PluginApi, Registry, RegistryConflictError, ToolProvider};
mod a2a;
pub mod approval;
pub mod auth;
pub mod federation;
pub mod governance;
pub mod oauth;
pub mod openapi;
pub mod ucp;
pub use oauth::{OAuthOptions, OAuthServer};
mod discovery;
mod guides;
mod links;
pub use guides::*;
mod mcp_analytics;
mod traffic;
pub use links::*;
pub use mcp_analytics::{McpAnalytics, McpAnalyticsOptions, McpCount};
pub use traffic::*;
mod mcp;
pub mod rate_limit;
pub use rate_limit::{RateDecision, RateLimiter};
pub mod schema;
mod schema_pattern;
pub use crate::registry::SERVER_CARD_SCHEMA_URL;
pub use a2a::{
    AgentOptions, AgentTaskStore, MemoryTaskStore, ReplyModes, StateTaskStore, TaskChange,
    TaskMutation, a2a_reply_modes, a2a_reply_parts,
};
use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, Bytes, HttpBody as _, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
pub use discovery::{
    AGENT_TYPE as A2A_AGENT_CARD_TYPE, CARD_TYPE as MCP_SERVER_CARD_TYPE,
    CATALOG_TYPE as AI_CATALOG_TYPE, estimate_markdown_tokens, markdown_page, prefers_markdown,
    web_mcp_loader,
};
use futures_util::{FutureExt, future::BoxFuture};
pub use mcp::{McpRuntime, McpSessionLimits};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    panic::AssertUnwindSafe,
    sync::Arc,
    time::Instant,
};
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

pub const VERSIONS: [&str; 5] = [
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
];
const CURRENT: &str = VERSIONS[0];
fn uuid() -> String {
    Uuid::new_v4().to_string()
}
pub(crate) fn digest(raw: &str) -> String {
    use std::fmt::Write as _;
    Sha256::digest(raw.as_bytes())
        .iter()
        .fold(String::with_capacity(64), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}
fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}
fn header<'a>(h: &'a HeaderMap, key: &str) -> &'a str {
    h.get(key).and_then(|v| v.to_str().ok()).unwrap_or_default()
}
fn credential(h: &HeaderMap) -> &str {
    header(h, "authorization")
        .trim()
        .split_once([' ', '\t'])
        .filter(|(k, _)| k.eq_ignore_ascii_case("bearer"))
        .map_or_else(|| header(h, "x-api-key").trim(), |(_, v)| v.trim())
}
fn set(h: &mut HeaderMap, k: &'static str, v: &str) {
    if let Ok(value) = HeaderValue::from_str(v) {
        h.insert(k, value);
    }
}
fn empty(code: u16) -> Response {
    StatusCode::from_u16(code).unwrap().into_response()
}
/// Retain the length of a known representation even after removing the body.
fn head_only(reply: &mut Response) {
    if !reply.headers().contains_key("content-length")
        && !matches!(reply.status().as_u16(), 100..=199 | 204 | 304)
        && let Some(bytes) = reply.body().size_hint().exact()
    {
        set(reply.headers_mut(), "content-length", &bytes.to_string());
    }
    *reply.body_mut() = Body::empty();
}
fn text(code: u16, typ: &str, body: String) -> Response {
    let mut r = Body::from(body).into_response();
    *r.status_mut() = StatusCode::from_u16(code).unwrap();
    set(
        r.headers_mut(),
        "content-type",
        &format!("{typ}; charset=utf-8"),
    );
    r
}
fn json_response(code: u16, body: Value) -> Response {
    text(code, "application/json", body.to_string())
}

/// Application errors are masked by default. Public RPC codes are opt-in.
#[derive(Debug, Clone)]
pub struct GatewayError {
    pub code: Option<i32>,
    pub message: String,
    pub conflict: Option<Box<RegistryConflictError>>,
}
impl GatewayError {
    fn conflict(c: RegistryConflictError) -> Self {
        Self {
            code: None,
            message: c.to_string(),
            conflict: Some(Box::new(c)),
        }
    }
    pub fn internal(reason: impl Into<String>) -> Self {
        Self {
            code: None,
            message: reason.into(),
            conflict: None,
        }
    }
    /// A caller-visible parse error. Never put private values in this message.
    pub fn input(message: impl Into<String>) -> Self {
        Self::public(-32602, message)
    }
    pub fn public(code: i32, reason: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: reason.into(),
            conflict: None,
        }
    }
}
impl std::fmt::Display for GatewayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(f)
    }
}
impl std::error::Error for GatewayError {}
pub type GatewayResult<T = Value> = Result<T, GatewayError>;

#[derive(Clone)]
pub struct ApiKey {
    pub key: String,
    pub name: Option<String>,
    pub scopes: Vec<String>,
}
#[derive(Clone, Debug)]
pub struct Principal {
    pub id: String,
    pub name: String,
    pub scopes: Vec<String>,
    pub anonymous: bool,
    pub tenant: Option<String>,
}
/// Scope decision for trusted host code. Approval and row access are separate.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolCallDecision {
    pub allowed: bool,
    pub reason: Option<&'static str>,
    pub required_scopes: Vec<String>,
}
impl Principal {
    pub fn has(&self, scopes: &[String]) -> bool {
        self.scopes.iter().any(|s| s == "*") || scopes.iter().all(|s| self.scopes.contains(s))
    }
    pub fn guest(sid: &str) -> Self {
        let id = if sid.is_empty() {
            format!("anon:req:{}", uuid())
        } else {
            format!("anon:sess:{}", &digest(sid)[..16])
        };
        Self {
            id,
            name: "anonymous".into(),
            scopes: vec![],
            anonymous: true,
            tenant: None,
        }
    }
}

/// An owned snapshot of the request passed to the application, never forwarded automatically.
#[derive(Clone)]
pub struct HttpRequest {
    pub method: Method,
    pub uri: Uri,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub remote_addr: Option<std::net::SocketAddr>,
}
#[derive(Clone)]
pub struct Call {
    pub gateway: Arc<AgentGateway>,
    pub principal: Principal,
    pub request: Arc<HttpRequest>,
    pub id: Value,
    pub tool: String,
    pub meta: Value,
    pub capabilities: Value,
    pub accepted_output_modes: Vec<String>,
    pub cancellation: CancellationToken,
    deadline: Option<Instant>,
    progress: Option<tokio::sync::mpsc::WeakSender<Value>>,
}
impl Call {
    fn new(
        g: Arc<AgentGateway>,
        request: Arc<HttpRequest>,
        principal: Principal,
        id: Value,
    ) -> Self {
        Self {
            gateway: g,
            principal,
            request,
            id,
            tool: String::new(),
            meta: json!({}),
            capabilities: json!({}),
            accepted_output_modes: vec![],
            cancellation: CancellationToken::new(),
            deadline: None,
            progress: None,
        }
    }
    /// Progress messages are sent only when explicitly negotiated.
    pub async fn progress(&self, progress: f64, total: Option<f64>, message: Option<&str>) {
        if !self.cancellation.is_cancelled()
            && let Some(tx) = self.progress.as_ref().and_then(|s| s.upgrade())
        {
            let mut data = json!({"progressToken":self.meta["progressToken"],"progress":progress});
            if let Some(v) = total {
                data["total"] = json!(v)
            }
            if let Some(v) = message {
                data["message"] = json!(v)
            }
            tokio::select! {
                biased;
                _=self.cancellation.cancelled()=>(),
                _=tx.send(json!({"jsonrpc":"2.0","method":"notifications/progress","params":data}))=>(),
            }
        }
    }
}

type InputParser = Arc<dyn Fn(Value) -> BoxFuture<'static, GatewayResult> + Send + Sync>;
pub type Handler = Arc<dyn Fn(Value, Call) -> BoxFuture<'static, GatewayResult> + Send + Sync>;
pub fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = GatewayResult> + Send + 'static,
{
    Arc::new(move |v, c| Box::pin(f(v, c)))
}
/// An adapter can return a declaration without modifying the live gateway.
#[derive(Clone)]
pub struct ImportedTool {
    pub descriptor: Value,
    pub handler: Handler,
}
impl ImportedTool {
    /// Registration applies the same access and approval checks as local tools.
    pub fn register(self, gateway: &mut AgentGateway) -> GatewayResult<()> {
        gateway.register("tools", self.descriptor, self.handler)?;
        Ok(())
    }
}
pub type RouteHandler = Arc<
    dyn Fn(Arc<AgentGateway>, Arc<HttpRequest>, Principal) -> BoxFuture<'static, Response>
        + Send
        + Sync,
>;
pub type Authenticator = Arc<
    dyn Fn(String, Arc<HttpRequest>) -> BoxFuture<'static, GatewayResult<Option<Principal>>>
        + Send
        + Sync,
>;
pub type Audit = Arc<dyn Fn(Value) + Send + Sync>;
/// Private diagnostics sink receiving stage, entry name and error. It must
/// never pass the cause directly to an HTTP response or public audit feed.
pub type Diagnostic = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

/// An HTTP waiter can disappear without returning a response. Deliver the
/// cancellation event from Drop even in that case.
struct CancellationAudit<'a> {
    gateway: &'a AgentGateway,
    event: Option<Value>,
    started: Instant,
}
impl<'a> CancellationAudit<'a> {
    fn new(gateway: &'a AgentGateway, event: Value) -> Self {
        Self {
            gateway,
            event: Some(event),
            started: Instant::now(),
        }
    }
    fn finish(&mut self) {
        self.event = None;
    }
}
impl Drop for CancellationAudit<'_> {
    fn drop(&mut self) {
        if let Some(mut event) = self.event.take() {
            event["cancelled"] = true.into();
            event["durationMs"] = json!(self.started.elapsed().as_millis());
            self.gateway.emit(event);
        }
    }
}
fn audit_time() -> String {
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub type Validator = Arc<dyn Fn(&Value, &Value, bool) -> Result<(), String> + Send + Sync>;

#[async_trait]
pub trait Quota: Send + Sync {
    /// Return maximum, window milliseconds, proxy trust and shared storage for offline review.
    /// Opaque custom quotas make governance capture fail closed.
    fn governance_settings(&self) -> Option<(i64, i64, bool, bool)> {
        None
    }
    async fn admit(
        &self,
        g: &AgentGateway,
        r: Arc<HttpRequest>,
        protected: bool,
    ) -> GatewayResult<(Option<Principal>, bool, HeaderMap)> {
        let p = if protected {
            g.identify(r.clone()).await?
        } else {
            None
        };
        let mut decision = self.check(&r, p.as_ref(), protected).await;
        for _ in 1..g.quota_units(&r) {
            if !decision.0 {
                break;
            }
            decision = self.check(&r, p.as_ref(), protected).await;
        }
        Ok((p, decision.0, decision.1))
    }
    async fn check(
        &self,
        request: &HttpRequest,
        caller: Option<&Principal>,
        protected: bool,
    ) -> (bool, HeaderMap);
}
#[async_trait]
pub trait ApprovalService: Send + Sync {
    /// Opaque services may decline local policy capture.
    fn governance_settings(&self) -> Option<governance::ApprovalSettings> {
        None
    }
    fn mount(self: Arc<Self>, _gateway: &mut AgentGateway) -> GatewayResult<()> {
        Ok(())
    }
    async fn authorize(
        &self,
        call: &Call,
        descriptor: &Value,
        args: &Value,
        params: &Value,
        modern: bool,
    ) -> GatewayResult<Option<Value>>;
}
/// Count the tokens in a complete Markdown response, including links and newlines.
pub type GuideTokenCounter = Arc<dyn Fn(&str) -> i64 + Send + Sync>;
#[derive(Clone, Default)]
pub struct Guides {
    pub agents: bool,
    pub agents_markdown: bool,
    pub llms_txt: bool,
    pub tokens: bool,
    /// Overrides the built-in estimate when supplied, on GET and HEAD.
    pub count_tokens: Option<GuideTokenCounter>,
    pub facts: Vec<(String, String)>,
}
#[derive(Clone, Default)]
pub struct Options {
    pub name: String,
    pub url: String,
    pub description: String,
    pub base_path: String,
    pub server_name: String,
    /// MCP implementation version sent in handshakes and server cards.
    /// Empty uses the installed SDK's [`crate::VERSION`].
    pub version: String,
    pub instructions: String,
    pub extra_versions: Vec<String>,
    pub server_card_url: Option<String>,
    pub allowed_hosts: Vec<String>,
    pub origins: Vec<String>,
    pub allow_private_network: bool,
    pub disabled: Vec<String>,
    pub keys: Vec<ApiKey>,
    pub required: bool,
    pub verify: Option<Authenticator>,
    pub authenticators: Vec<Authenticator>,
    pub oauth: Option<Arc<OAuthServer>>,
    pub audience: Vec<String>,
    pub authorization_servers: Vec<String>,
    pub allow_implicit_policy: bool,
    pub expose_errors: bool,
    pub guides: Guides,
    pub web_mcp: Value,
    pub catalog_version: String,
    pub catalog_entries: Vec<Value>,
    pub a2a: AgentOptions,
    pub before: Option<Handler>,
    pub after: Option<Handler>,
    pub validator: Option<Validator>,
    pub on_event: Option<Audit>,
    pub on_error: Option<Diagnostic>,
    pub mcp_session_limits: McpSessionLimits,
    /// Deadline for reading a request body, independent of tool execution.
    /// Defaults to 15 seconds.
    pub body_read_timeout: Option<std::time::Duration>,
    pub quota: Option<Arc<dyn Quota>>,
    pub approvals: Option<Arc<dyn ApprovalService>>,
    pub max_body_bytes: usize,
}
impl Options {
    pub fn site(name: impl Into<String>, url: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            url: url.into(),
            ..Default::default()
        }
    }
}
struct Entry {
    info: Value,
    key: String,
    scopes: Vec<String>,
    run: Handler,
    project: Option<schema::Projection>,
    parse: Option<InputParser>,
    original: Value,
    timeout: u64,
}

fn normalized(raw: &str) -> Option<Url> {
    if raw
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '@' | '\\' | '%'))
    {
        return None;
    }
    let u = Url::parse(raw).ok()?;
    if !matches!(u.scheme(), "http" | "https")
        || u.query().is_some()
        || u.fragment().is_some()
        || u.path() != "/"
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return None;
    }
    u.host_str()?;
    Some(u)
}
fn valid_scopes(v: &[String]) -> bool {
    let mut keys = HashSet::new();
    v.iter().all(|s| !s.trim().is_empty() && keys.insert(s))
}
/// Mutable builder until the application takes ownership through `router()`.
pub struct AgentGateway {
    opts: Options,
    origin: Url,
    info: Value,
    versions: Vec<String>,
    origins: HashSet<String>,
    hosts: HashSet<String>,
    keys: Vec<([u8; 32], Principal)>,
    entries: HashMap<&'static str, Registry<Entry>>,
    skills: Registry<Value>,
    routes: HashMap<(Method, String), (bool, RouteHandler, bool)>,
    route_order: Vec<(Method, String)>,
    pub mcp: McpRuntime,
    mcp_analytics: Option<McpAnalytics>,
    agent: a2a::Runtime,
}

#[derive(Clone)]
struct McpDenied;
impl AgentGateway {
    pub fn new(mut opts: Options) -> GatewayResult<Self> {
        let origin = normalized(&opts.url)
            .ok_or_else(|| GatewayError::internal("Expected an HTTP(S) origin"))?;
        if opts.mcp_session_limits.total == 0
            || opts.mcp_session_limits.per_principal == 0
            || opts.body_read_timeout.is_some_and(|v| v.is_zero())
        {
            return Err(GatewayError::internal(
                "Invalid session bound or read timeout",
            ));
        }
        if opts.name.trim().is_empty()
            || (!opts.base_path.is_empty()
                && (!opts.base_path.starts_with('/')
                    || opts.base_path.contains("//")
                    || opts.base_path.split('/').any(|part| {
                        matches!(part, "." | "..")
                            || part
                                .bytes()
                                .any(|b| !b.is_ascii_alphanumeric() && !b"-_.~".contains(&b))
                    })))
        {
            return Err(GatewayError::internal("Invalid site or base path"));
        }
        // OAuth issuer and state keys must retain the host's exact spelling,
        // including an explicit default port. Host checks use the canonical URL.
        let configured_url = opts.url.trim_end_matches('/').to_owned();
        opts.url = origin.origin().ascii_serialization();
        opts.base_path = opts.base_path.trim_end_matches('/').into();
        if opts.version.is_empty() {
            opts.version = crate::VERSION.into()
        }
        if opts.catalog_version.is_empty() {
            opts.catalog_version = "0.9".into()
        }
        opts.instructions = opts.instructions.trim().to_owned();
        if opts.instructions.is_empty() {
            opts.instructions = format!("Agent endpoint for {}.", opts.name)
        }
        if opts.max_body_bytes == 0 {
            opts.max_body_bytes = 1 << 20
        }
        if !matches!(
            str_field(&opts.web_mcp, "credentials"),
            "" | "omit" | "same-origin"
        ) || !matches!(
            str_field(&opts.web_mcp, "result"),
            "" | "raw" | "structured"
        ) {
            return Err(GatewayError::internal("Invalid WebMCP transport"));
        }
        let mut origins = HashSet::new();
        for item in &opts.origins {
            let value = if item == "*" {
                "*".to_string()
            } else {
                normalized(item)
                    .ok_or_else(|| GatewayError::internal("Invalid origin"))?
                    .origin()
                    .ascii_serialization()
            };
            if &value != item {
                return Err(GatewayError::internal("Expected a serialized origin"));
            }
            origins.insert(value);
        }
        let mut hosts = HashSet::from([origin.authority().to_owned()]);
        for authority in &opts.allowed_hosts {
            if authority.contains(['/', '?', '#']) {
                return Err(GatewayError::internal("Invalid authority"));
            }
            let value = normalized(&format!("{}://{authority}", origin.scheme()))
                .ok_or_else(|| GatewayError::internal("Invalid authority"))?;
            hosts.insert(value.authority().into());
        }
        let mut keys = Vec::new();
        for value in opts.keys.drain(..) {
            let hash: [u8; 32] = Sha256::digest(value.key.as_bytes()).into();
            let short = &digest(&value.key)[..8];
            if value.key.trim().is_empty()
                || !valid_scopes(&value.scopes)
                || keys
                    .iter()
                    .any(|(stored, _): &([u8; 32], Principal)| stored[..4] == hash[..4])
            {
                return Err(GatewayError::internal("Invalid key or duplicate key id"));
            }
            keys.push((
                hash,
                Principal {
                    id: format!("key:{short}"),
                    name: value.name.unwrap_or_else(|| format!("key-{short}")),
                    scopes: value.scopes,
                    anonymous: false,
                    tenant: None,
                },
            ));
        }
        if !valid_scopes(&opts.a2a.scopes)
            || (opts.required || !opts.a2a.scopes.is_empty())
                && keys.is_empty()
                && opts.authenticators.is_empty()
                && opts.verify.is_none()
                && opts.oauth.is_none()
        {
            return Err(GatewayError::internal(
                "Invalid scopes or no identity source",
            ));
        }
        let versions = opts
            .extra_versions
            .iter()
            .cloned()
            .chain(VERSIONS.map(String::from))
            .collect();
        let server_name = if opts.server_name.is_empty() {
            "agentgate"
        } else {
            &opts.server_name
        };
        let info = json!({"name":server_name,"version":opts.version});
        let agent = a2a::Runtime::new(&opts.a2a);
        let mut gateway = Self {
            opts,
            origin,
            info,
            versions,
            origins,
            hosts,
            keys,
            entries: HashMap::from([
                ("tools", Registry::default()),
                ("resources", Registry::default()),
                ("prompts", Registry::default()),
            ]),
            skills: Registry::default(),
            routes: HashMap::new(),
            route_order: vec![],
            mcp: McpRuntime::default(),
            mcp_analytics: None,
            agent,
        };
        if let Some(raw) = gateway
            .opts
            .server_card_url
            .take()
            .filter(|s| !s.is_empty())
        {
            if raw.starts_with("//") || raw.chars().any(char::is_control) {
                return Err(GatewayError::internal("Invalid server card URL"));
            }
            gateway.opts.server_card_url = Some(
                gateway
                    .public_url(&raw)
                    .ok_or_else(|| GatewayError::internal("Invalid server card URL"))?,
            );
        }
        if let Some(server) = gateway.opts.oauth.clone() {
            server.mount(&mut gateway, &configured_url)?
        } else if !gateway.opts.authorization_servers.is_empty() {
            gateway.route(Method::GET,oauth::PROTECTED,false,|g,_,_|async move{
                json_response(200,json!({"resource":g.opts.audience.first().unwrap_or(&g.opts.url),
                    "authorization_servers":g.opts.authorization_servers,"bearer_methods_supported":["header"]}))
            })?;
        }
        if let Some(service) = gateway.opts.approvals.clone() {
            service.mount(&mut gateway)?
        }
        for skill in &gateway.opts.a2a.skills {
            gateway.add_skill(skill.clone(), "config")?;
        }
        Ok(gateway)
    }
    pub fn path(&self, path: &str) -> String {
        format!("{}/{}", self.opts.base_path, path.trim_start_matches('/'))
    }
    pub fn absolute(&self, path: &str) -> String {
        format!("{}{}", self.opts.url, self.path(path))
    }
    pub(crate) fn has_identity(&self) -> bool {
        !self.keys.is_empty()
            || !self.opts.authenticators.is_empty()
            || self.opts.verify.is_some()
            || self.opts.oauth.is_some()
    }
    fn enabled(&self, key: &str) -> bool {
        !self.opts.disabled.iter().any(|v| v == key)
    }
    pub fn plugin(
        &mut self,
        f: impl FnOnce(&mut Self) -> GatewayResult<()>,
    ) -> GatewayResult<&mut Self> {
        f(self)?;
        Ok(self)
    }
    pub fn route<F, Fut>(
        &mut self,
        method: Method,
        path: &str,
        protected: bool,
        run: F,
    ) -> GatewayResult<&mut Self>
    where
        F: Fn(Arc<AgentGateway>, Arc<HttpRequest>, Principal) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Response> + Send + 'static,
    {
        self.mount(
            &[method],
            path,
            protected,
            false,
            Arc::new(move |g, r, p| Box::pin(run(g, r, p))),
        )
    }
    /// Mount a renderer for both GET and HEAD under the same policy.
    pub fn document<F, Fut>(
        &mut self,
        path: &str,
        protected: bool,
        run: F,
    ) -> GatewayResult<&mut Self>
    where
        F: Fn(Arc<AgentGateway>, Arc<HttpRequest>, Principal) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Response> + Send + 'static,
    {
        self.mount(
            &[Method::GET, Method::HEAD],
            path,
            protected,
            true,
            Arc::new(move |g, r, p| Box::pin(run(g, r, p))),
        )
    }
    fn fixed(path: &str) -> &str {
        match path.trim_end_matches('/') {
            "" => "/",
            v => v,
        }
    }
    fn mount(
        &mut self,
        methods: &[Method],
        path: &str,
        protected: bool,
        document: bool,
        run: RouteHandler,
    ) -> GatewayResult<&mut Self> {
        let fixed = Self::fixed(path);
        if !path.starts_with('/')
            || discovery::reserved(fixed)
            || methods
                .iter()
                .any(|m| self.routes.contains_key(&(m.clone(), fixed.to_owned())))
        {
            return Err(GatewayError::internal(
                "Invalid, reserved or duplicate route",
            ));
        }
        for method in methods {
            let key = (method.clone(), fixed.to_owned());
            self.route_order.push(key.clone());
            self.routes.insert(key, (protected, run.clone(), document));
        }
        Ok(self)
    }
    fn route_matches(pattern: &str, path: &str) -> bool {
        pattern == path
            || pattern.ends_with("/*") && path.starts_with(&pattern[..pattern.len() - 1])
    }
    fn match_route(&self, verb: &Method, path: &str) -> Option<&(bool, RouteHandler, bool)> {
        self.route_order
            .iter()
            .find(|(method, pattern)| {
                (method == verb || method.as_str() == "ANY") && Self::route_matches(pattern, path)
            })
            .and_then(|k| self.routes.get(k))
    }
    /// Check whether an adapter should forward a request. Includes the configured base path.
    pub fn matches_path(&self, pathname: &str) -> bool {
        let Ok(url) = self.origin.join(pathname) else {
            return false;
        };
        let raw = Self::fixed(url.path());
        if self.oauth_metadata_path(raw).is_some() {
            return true;
        }
        let Some(path) = raw
            .strip_prefix(&self.opts.base_path)
            .filter(|p| p.starts_with('/'))
        else {
            return false;
        };
        self.builtin_document(raw)
            || path == "/health"
            || path == "/mcp" && self.enabled("mcp")
            || path == "/a2a" && self.enabled("a2a")
            || self
                .route_order
                .iter()
                .any(|(_, pattern)| Self::route_matches(pattern, path))
    }
    fn register(
        &mut self,
        kind: &'static str,
        info: Value,
        run: Handler,
    ) -> GatewayResult<&mut Self> {
        self.register_named(kind, info, run, "gateway")?;
        Ok(self)
    }
    fn register_named(
        &self,
        kind: &'static str,
        info: Value,
        run: Handler,
        owner: &str,
    ) -> GatewayResult<()> {
        self.register_parsed(kind, info, run, owner, None)
    }
    fn register_parsed(
        &self,
        kind: &'static str,
        mut info: Value,
        run: Handler,
        owner: &str,
        parse: Option<InputParser>,
    ) -> GatewayResult<()> {
        let key = str_field(&info, if kind == "resources" { "uri" } else { "name" }).to_owned();
        if key.trim().is_empty() {
            return Err(GatewayError::internal("Duplicate or missing entry name"));
        }
        let allowed = |field: &str| {
            matches!(
                field,
                "name" | "title" | "description" | "icons" | "_meta" | "scopes" | "public"
            ) || match kind {
                "tools" => matches!(
                    field,
                    "inputSchema"
                        | "outputSchema"
                        | "annotations"
                        | "execution"
                        | "requiresApproval"
                        | "timeoutMs"
                ),
                "resources" => matches!(field, "uri" | "mimeType" | "annotations" | "size"),
                "prompts" => field == "arguments",
                _ => false,
            }
        };
        if let Some(field) = info
            .as_object()
            .and_then(|o| o.keys().find(|name| !allowed(name)))
        {
            return Err(GatewayError::internal(format!(
                "Unknown {kind} declaration field: {field}"
            )));
        }
        if ["public", "requiresApproval"]
            .iter()
            .any(|k| info.get(*k).is_some_and(|v| !v.is_boolean()))
        {
            return Err(GatewayError::internal("Expected a boolean access policy"));
        }
        let scopes: Vec<String> = match info.get("scopes") {
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|_| GatewayError::internal("Invalid scopes"))?,
            None => vec![],
        };
        if !valid_scopes(&scopes)
            || info["public"] == true && !scopes.is_empty()
            || info["public"] == false && scopes.is_empty()
            || !scopes.is_empty()
                && self.keys.is_empty()
                && self.opts.authenticators.is_empty()
                && self.opts.verify.is_none()
                && self.opts.oauth.is_none()
        {
            return Err(GatewayError::internal(
                "Invalid scopes or no identity source",
            ));
        }
        let mut project = None;
        let mut original = Value::Null;
        let timeout = info
            .get("timeoutMs")
            .map_or(30000, |v| v.as_u64().unwrap_or(0));
        if kind == "tools" {
            let public = info["public"] == true;
            if key.len() > 128
                || key
                    .bytes()
                    .any(|b| !b.is_ascii_alphanumeric() && !b"_.-".contains(&b))
                || !public && scopes.is_empty() && !self.opts.allow_implicit_policy
                || info["requiresApproval"] == true && self.opts.approvals.is_none()
                || timeout == 0
                || timeout > u32::MAX as u64
            {
                return Err(GatewayError::internal("Invalid or missing tool policy"));
            }
            if info.get("inputSchema").is_none() {
                info["inputSchema"] = json!({"type":"object"})
            }
            if !info["inputSchema"].is_object() {
                return Err(GatewayError::internal("Expected tool input schema"));
            }
            if info
                .get("outputSchema")
                .is_some_and(|s| s["type"] != "object")
            {
                return Err(GatewayError::internal(
                    "Tool output schema requires an object root",
                ));
            }
            original = info["inputSchema"].clone();
            project = schema::compact(&mut info)?;
        } else {
            if kind == "prompts"
                && info.get("arguments").is_some_and(|items| {
                    items.as_array().is_none_or(|args| {
                        args.iter().any(|arg| {
                            str_field(arg, "name").trim().is_empty()
                                || arg.get("required").is_some_and(|v| !v.is_boolean())
                        })
                    })
                })
            {
                return Err(GatewayError::internal("Invalid prompt arguments"));
            }
            info.as_object_mut().unwrap().remove("public");
            info.as_object_mut().unwrap().remove("scopes");
        }
        self.entries[kind]
            .register(
                &key,
                Entry {
                    info,
                    key: key.clone(),
                    scopes,
                    run,
                    project,
                    parse,
                    original,
                    timeout,
                },
                owner,
            )
            .map_err(GatewayError::conflict)
    }
    /// The advertised input schema describes the wire object. The parser replaces
    /// plain input validation and returns the object for approval, hooks and execution.
    pub fn tool_with_parser<P, PFut, F, Fut>(
        &mut self,
        descriptor: Value,
        parse: P,
        f: F,
    ) -> GatewayResult<&mut Self>
    where
        P: Fn(Value) -> PFut + Send + Sync + 'static,
        PFut: Future<Output = GatewayResult> + Send + 'static,
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.register_parsed(
            "tools",
            descriptor,
            handler(f),
            "gateway",
            Some(Arc::new(move |v| Box::pin(parse(v)))),
        )?;
        Ok(self)
    }
    pub fn tool<F, Fut>(&mut self, descriptor: Value, f: F) -> GatewayResult<&mut Self>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.register("tools", descriptor, handler(f))
    }
    pub fn resource<F, Fut>(&mut self, descriptor: Value, f: F) -> GatewayResult<&mut Self>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.register("resources", descriptor, handler(f))
    }
    pub fn prompt<F, Fut>(&mut self, descriptor: Value, f: F) -> GatewayResult<&mut Self>
    where
        F: Fn(Value, Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = GatewayResult> + Send + 'static,
    {
        self.register("prompts", descriptor, handler(f))
    }

    /// Returns None for an unknown tool. Never forward denied scopes to an untrusted caller.
    pub fn decide_tool_call(&self, p: &Principal, name: &str) -> Option<ToolCallDecision> {
        let entry = self.entries["tools"].get(name)?;
        let allowed = p.has(&entry.scopes);
        Some(ToolCallDecision {
            allowed,
            reason: (!allowed).then_some("missing_scopes"),
            required_scopes: if allowed {
                vec![]
            } else {
                entry.scopes.clone()
            },
        })
    }
    /// Check a registered resource URI or prompt name.
    pub fn can_read(&self, p: &Principal, kind: &str, key: &str) -> bool {
        matches!(kind, "resources" | "prompts")
            && self.entries[kind]
                .get(key)
                .is_some_and(|e| p.has(&e.scopes))
    }
    pub fn visible(&self, kind: &str, p: &Principal) -> Vec<Value> {
        self.entries
            .get(kind)
            .into_iter()
            .flat_map(Registry::list)
            .filter(|e| p.has(&e.scopes))
            .map(|e| e.info.clone())
            .collect()
    }
    fn capabilities(&self) -> Value {
        let mut value = json!({});
        for (kind, items) in &self.entries {
            if !items.is_empty() {
                value[*kind] = json!({"listChanged":false});
                if *kind == "resources" {
                    value[*kind]["subscribe"] = false.into()
                }
            }
        }
        value
    }
    fn instructions(&self) -> String {
        let mut body = self.opts.instructions.clone();
        for e in self.entries["tools"].list() {
            if e.project.is_some() && e.scopes.is_empty() {
                body.push_str(&format!("\nFor {}, use responseMode: \"compact\" for a smaller result or omit it for full details.",e.key))
            }
        }
        body
    }
    fn diagnostic(&self, stage: &str, name: &str, cause: &str) {
        if let Some(sink) = &self.opts.on_error {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| sink(stage, name, cause)));
        } else {
            let clean = |v: &str| {
                v.chars()
                    .take(1024)
                    .flat_map(char::escape_debug)
                    .collect::<String>()
            };
            eprintln!(
                "[agentgate] {} {}: {}",
                clean(stage),
                clean(name),
                clean(cause)
            );
        }
    }
    /// Report a host-defined event through the gateway audit hook.
    pub fn emit(&self, mut event: Value) {
        if let Some(f) = &self.opts.on_event {
            event["ts"] = audit_time().into();
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| f(event)));
        }
    }
    fn quota_units(&self, req: &HttpRequest) -> u16 {
        if req.method != Method::POST
            || !self.enabled("mcp")
            || Self::fixed(req.uri.path()).strip_prefix(&self.opts.base_path) != Some("/mcp")
            || req.body.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'[')
        {
            return 1;
        }
        // Invalid/unsupported messages are refused by the MCP transport. A
        // valid legacy batch must fit in the quota before any entry executes.
        match serde_json::from_slice::<Value>(&req.body) {
            Ok(Value::Array(items)) if (1..=256).contains(&items.len()) => items.len() as u16,
            _ => 1,
        }
    }
    /// Check identity on a host route. Return 401 for a rejected credential,
    /// or a retryable 503 if its authority is temporarily unavailable.
    /// This does not charge a quota or authorize a particular tool.
    pub async fn require_auth(&self, request: Arc<HttpRequest>) -> Result<Principal, Response> {
        self.identify(request)
            .await
            .map_err(|_| self.identity_unavailable())?
            .ok_or_else(|| self.unauthorized())
    }
    fn identity_unavailable(&self) -> Response {
        self.diagnostic(
            "authentication",
            "identity",
            "identity provider or store temporarily unavailable",
        );
        self.emit(json!({"type":"auth","outcome":"temporarily_unavailable"}));
        let mut out = json_response(503, json!({"error":"temporarily_unavailable"}));
        set(out.headers_mut(), "retry-after", "1");
        set(out.headers_mut(), "cache-control", "private, no-store");
        out
    }
    fn unauthorized(&self) -> Response {
        let mut out = json_response(
            401,
            json!({"error":"unauthorized","message":"Send a bearer token in Authorization or an API key in X-Api-Key."}),
        );
        set(
            out.headers_mut(),
            "www-authenticate",
            &self.bearer_challenge(),
        );
        out
    }
    async fn identify(&self, request: Arc<HttpRequest>) -> GatewayResult<Option<Principal>> {
        let h = &request.headers;
        let token = credential(h);
        if token.is_empty() {
            return Ok((!self.opts.required).then(|| Principal::guest(header(h, "mcp-session-id"))));
        }
        let hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        for (key, p) in &self.keys {
            if bool::from(hash.ct_eq(key)) {
                return Ok(Some(p.clone()));
            }
        }
        if let Some(server) = &self.opts.oauth
            && let Some(caller) = server
                .verify(token)
                .await
                .map_err(|_| GatewayError::internal("OAuth state unavailable"))?
        {
            return Ok(Some(caller));
        }
        for authenticate in self
            .opts
            .verify
            .iter()
            .chain(self.opts.authenticators.iter())
        {
            if let Some(p) = authenticate(token.to_owned(), request.clone()).await? {
                return Ok(Some(p));
            }
        }
        Ok(None)
    }
    pub fn router(self) -> Router {
        Arc::new(self).shared_router()
    }
    /// Keep an Arc to install or remove trusted plugin entries between requests.
    pub fn shared_router(self: Arc<Self>) -> Router {
        Router::new().fallback(Self::serve).with_state(self)
    }
    async fn serve(State(g): State<Arc<Self>>, req: Request) -> Response {
        g.handle(req).await
    }
    pub async fn handle(self: &Arc<Self>, request: Request) -> Response {
        let started = Instant::now();
        let path = request.uri().path().to_owned();
        let method = request.method().clone();
        let mut audit = CancellationAudit::new(
            self,
            json!({"type":"request","path":Self::fixed(&path),"method":method.as_str(),"status":499}),
        );
        let from = header(request.headers(), "origin").to_owned();
        let allowed = !request.headers().contains_key("origin")
            || from == self.opts.url
            || from != "*" && self.origins.contains(&from);
        let mut reply = AssertUnwindSafe(self.dispatch(request, allowed))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                self.diagnostic("request", method.as_str(), "handler panicked");
                json_response(500, json!({"error":"internal_error"}))
            });
        if method == Method::HEAD {
            head_only(&mut reply);
        }
        let denied = reply.extensions().get::<McpDenied>().is_some();
        let h = reply.headers_mut();
        discovery::vary(h, "Origin");
        if !h.contains_key("access-control-allow-origin") && !denied {
            if self.origins.contains("*") {
                set(h, "access-control-allow-origin", "*")
            } else if self.origins.contains(&from) {
                set(h, "access-control-allow-origin", &from)
            }
        }
        set(
            h,
            "access-control-expose-headers",
            "link, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, www-authenticate, payment-receipt",
        );
        if self.enabled("aiCatalog") && !h.contains_key("link") {
            set(
                h,
                "link",
                &format!(
                    "<{}>; rel=\"ai-catalog\"; type=\"{}\"",
                    self.absolute(discovery::CATALOG),
                    discovery::CATALOG_TYPE
                ),
            )
        }
        audit.finish();
        if method != Method::OPTIONS || reply.status().as_u16() != 204 {
            self.emit(json!({"type":"request","path":Self::fixed(&path),"method":method.as_str(),"status":reply.status().as_u16(),"durationMs":started.elapsed().as_millis()}));
        }
        reply
    }
    async fn dispatch(self: &Arc<Self>, request: Request, allowed: bool) -> Response {
        let unknown = || json_response(404, json!({"error":"not_found"}));
        let (mut parts, body) = request.into_parts();
        if parts.headers.get_all("accept").iter().count() > 1 {
            let accept = links::values(&parts.headers, "accept");
            set(&mut parts.headers, "accept", &accept);
        }
        let raw = Self::fixed(parts.uri.path());
        let Some(path) = raw
            .strip_prefix(&self.opts.base_path)
            .filter(|v| v.starts_with('/'))
            .map(str::to_owned)
            .or_else(|| self.oauth_metadata_path(raw))
        else {
            return unknown();
        };
        let h = &parts.headers;
        if [
            "origin",
            "host",
            "authorization",
            "x-api-key",
            "mcp-session-id",
            "mcp-protocol-version",
            "mcp-name",
            "mcp-method",
            "a2a-version",
            "sec-fetch-site",
        ]
        .iter()
        .any(|k| h.get_all(*k).iter().count() > 1 || h.get(*k).is_some_and(|v| v.to_str().is_err()))
        {
            return empty(400);
        }
        if path == "/mcp" && self.enabled("mcp") {
            let origin_host = parts.uri.authority().map(|v| v.as_str());
            let host = origin_host.unwrap_or_else(|| header(h, "host"));
            let parse = |v: &str| normalized(&format!("{}://{v}", self.origin.scheme()));
            let addr = parse(host);
            if !allowed
                || host.contains(['/', '?', '#'])
                || !addr
                    .as_ref()
                    .is_some_and(|u| self.hosts.contains(u.authority()))
                || h.contains_key("host")
                    && (header(h, "host").contains(['/', '?', '#'])
                        || parse(header(h, "host")) != addr)
            {
                let mut reply = empty(403);
                set(reply.headers_mut(), "cache-control", "no-store");
                reply.extensions_mut().insert(McpDenied);
                return reply;
            }
        }
        if parts.method == Method::OPTIONS {
            let mut reply = empty(204);
            let out = reply.headers_mut();
            let (verbs, fields) = if self.enabled("a2a") {
                match path.as_str() {
                    "/a2a" => (
                        "POST, OPTIONS",
                        "accept, content-type, authorization, x-api-key, a2a-version",
                    ),
                    "/.well-known/agent-card.json" => (
                        "GET, HEAD, OPTIONS",
                        "accept, content-type, authorization, x-api-key, a2a-version",
                    ),
                    "/.well-known/agent.json" => (
                        "GET, HEAD, OPTIONS",
                        "accept, content-type, authorization, x-api-key",
                    ),
                    _ => (
                        "GET, POST, DELETE, OPTIONS",
                        "content-type, authorization, payment-authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id",
                    ),
                }
            } else {
                (
                    "GET, POST, DELETE, OPTIONS",
                    "content-type, authorization, payment-authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id",
                )
            };
            set(out, "allow", verbs);
            set(out, "access-control-allow-methods", verbs);
            set(out, "access-control-allow-headers", fields);
            set(out, "access-control-max-age", "86400");
            set(
                out,
                "vary",
                "Origin, Access-Control-Request-Method, Access-Control-Request-Private-Network",
            );
            let origin = header(h, "origin");
            if self.opts.allow_private_network
                && origin != "*"
                && self.origins.contains(origin)
                && !header(h, "access-control-request-method").is_empty()
                && h.get_all("access-control-request-private-network")
                    .iter()
                    .count()
                    == 1
                && header(h, "access-control-request-private-network") == "true"
            {
                set(out, "access-control-allow-origin", origin);
                set(out, "access-control-allow-private-network", "true");
            }
            return reply;
        }
        let deadline = self
            .opts
            .body_read_timeout
            .unwrap_or(std::time::Duration::from_secs(15));
        let data = match tokio::time::timeout(deadline, to_bytes(body, self.opts.max_body_bytes))
            .await
        {
            Ok(Ok(bytes)) => bytes,
            Err(_) => return json_response(408, json!({"error":"request_timeout"})),
            Ok(Err(error))
                if std::error::Error::source(&error)
                    .is_some_and(|source| source.is::<http_body_util::LengthLimitError>()) =>
            {
                return json_response(
                    413,
                    json!({
                        "error":"payload_too_large",
                        "message": format!("Request body exceeds {} bytes",self.opts.max_body_bytes)
                    }),
                );
            }
            Ok(Err(_)) => return json_response(400, json!({"error":"invalid_request"})),
        };
        let remote_addr = parts
            .extensions
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .map(|v| v.0);
        let verb = parts.method;
        let custom = if discovery::reserved(&path)
            || matches!(verb, Method::GET | Method::HEAD) && self.builtin_document(raw)
        {
            None
        } else {
            self.match_route(&verb, &path)
        };
        let built_in_card = path == discovery::TOOLS && self.builtin_document(raw);
        let request = Arc::new(HttpRequest {
            method: verb.clone(),
            uri: parts.uri,
            headers: parts.headers,
            body: data,
            remote_addr,
        });
        let protected = path == "/mcp"
            && self.enabled("mcp")
            && matches!(verb, Method::GET | Method::POST | Method::DELETE)
            || built_in_card && matches!(verb, Method::GET | Method::HEAD)
            || path == "/a2a" && self.enabled("a2a") && verb == Method::POST
            || custom.is_some_and(|r| r.0);
        let decision = if path == "/health" && verb == Method::GET && custom.is_none() {
            Ok((None, true, HeaderMap::new()))
        } else if let Some(q) = &self.opts.quota {
            q.admit(self, request.clone(), protected).await
        } else if protected {
            self.identify(request.clone())
                .await
                .map(|caller| (caller, true, HeaderMap::new()))
        } else {
            Ok((None, true, HeaderMap::new()))
        };
        let Ok((caller, ok, mut quota)) = decision else {
            return self.identity_unavailable();
        };
        let caller = caller.or_else(|| {
            (path == discovery::TOOLS
                && (verb == Method::GET || verb == Method::HEAD)
                && header(&request.headers, "authorization").is_empty()
                && header(&request.headers, "x-api-key").is_empty())
            .then(|| Principal::guest(""))
        });
        let mut reply = if !ok {
            let retry = quota
                .remove("agentgate-retry-ms")
                .and_then(|v| v.to_str().ok()?.parse::<i64>().ok())
                .unwrap_or(1000);
            json_response(
                429,
                json!({"error":"rate_limited","message":"Too many requests","retryAfterMs":retry}),
            )
        } else if protected && caller.is_none() {
            let mut out = self.unauthorized();
            if path == discovery::TOOLS {
                set(out.headers_mut(), "cache-control", "private, no-store");
                set(out.headers_mut(), "vary", "authorization, x-api-key");
            }
            out
        } else {
            let p = caller.unwrap_or_else(|| Principal::guest(""));
            if let Some((_, handler, _)) = custom {
                handler(self.clone(), request, p).await
            } else if path == "/health" && verb == Method::GET {
                json_response(200, json!({"ok":true,"name":self.opts.name}))
            } else if path == "/mcp"
                && self.enabled("mcp")
                && matches!(verb, Method::POST | Method::GET | Method::DELETE)
            {
                self.mcp_handle(request, p).await
            } else if path == "/a2a" && verb == Method::POST && self.enabled("a2a") {
                self.a2a_handle(request, p).await
            } else if verb == Method::GET || verb == Method::HEAD {
                self.render_document(&path, &request, &p)
                    .unwrap_or_else(unknown)
            } else {
                unknown()
            }
        };
        reply.headers_mut().extend(quota);
        reply
    }
}
