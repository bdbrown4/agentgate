//! Opt-in, bounded traffic counters and anonymous cross-origin document reads.
use super::*;
use std::{
    collections::BTreeMap,
    sync::{Mutex, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

/// Fixed document labels and unprefixed discovery paths.
pub const DOCUMENT_PATHS: [(&str, &str); 10] = [
    ("llms", "/llms.txt"),
    ("agents-md", "/agents.md"),
    ("agents", "/agents"),
    ("catalog", "/.well-known/ai-catalog.json"),
    ("a2a-card", "/.well-known/agent-card.json"),
    ("a2a-alias", "/.well-known/agent.json"),
    ("mcp-tool-card", "/.well-known/mcp-server-card.json"),
    ("mcp-connection-card", "/mcp/server-card"),
    ("mcp-connection-alias", "/.well-known/mcp/server-card.json"),
    ("webmcp-script", "/webmcp.js"),
];

const HOUR: u64 = 3_600_000;
#[derive(Clone, Debug, serde::Serialize)]
pub struct AgentCount {
    pub hour: u64,
    pub surface: String,
    pub method: String,
    pub outcome: &'static str,
    pub count: u64,
}
#[derive(Clone, Default)]
pub struct CounterOptions {
    pub base_path: String,
    pub domain_root: bool,
    pub hours: Option<u8>,
    pub on_count: Option<Arc<dyn Fn(AgentCount) + Send + Sync>>,
}
#[derive(Clone, Default)]
struct Counted(Vec<Weak<()>>);

pub struct AgentCounter {
    paths: HashMap<String, String>,
    options: CounterOptions,
    hours: u64,
    totals: Mutex<Vec<AgentCount>>,
    marker: Arc<()>,
}
impl AgentCounter {
    pub fn new(options: CounterOptions) -> GatewayResult<Self> {
        let hours = options.hours.unwrap_or(24);
        if !(1..=24).contains(&hours) {
            return Err(GatewayError::internal("hours must be 1 through 24"));
        }
        let base = options.base_path.trim_matches('/');
        let prefix = if base.is_empty() {
            String::new()
        } else {
            format!("/{base}")
        };
        let mut paths = HashMap::new();
        for (k, path) in DOCUMENT_PATHS
            .into_iter()
            .chain([("mcp", "/mcp"), ("a2a", "/a2a")])
        {
            paths.insert(format!("{prefix}{path}"), k.into());
            if options.domain_root
                && !prefix.is_empty()
                && matches!(k, "catalog" | "mcp-connection-alias" | "mcp-tool-card")
            {
                paths.insert(path.into(), format!("root-{k}"));
            }
        }
        if options.domain_root {
            paths.insert("/".into(), "homepage".into());
        }
        for (p, k) in [
            ("/.well-known/ucp", "ucp-profile"),
            ("/ucp/mcp", "ucp-mcp"),
            ("/ucp/catalog/search", "ucp-search"),
            ("/ucp/catalog/lookup", "ucp-lookup"),
            ("/ucp/catalog/product", "ucp-product"),
        ] {
            paths.insert(p.into(), k.into());
        }
        Ok(Self {
            paths,
            options,
            hours: hours.into(),
            totals: Mutex::new(vec![]),
            marker: Arc::new(()),
        })
    }
    fn prune(&self, totals: &mut Vec<AgentCount>) -> u64 {
        let hour = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            / 3600
            * HOUR;
        totals.retain(|v| v.hour <= hour && v.hour > hour.saturating_sub(self.hours * HOUR));
        hour
    }
    /// Use the same request, or pass the original request on a rewrite. Markers live only in request extensions.
    pub fn record(
        &self,
        r: &mut Request,
        status: u16,
        original: Option<&mut Request>,
        markdown: bool,
    ) {
        let incoming = if self.options.domain_root {
            original.as_deref().unwrap_or(r)
        } else {
            &*r
        };
        let method = incoming.method().as_str();
        if !matches!(method, "GET" | "HEAD" | "POST") {
            return;
        }
        let surface = if markdown {
            "markdown"
        } else {
            match self
                .paths
                .get(incoming.uri().path())
                .or_else(|| self.paths.get(r.uri().path()))
            {
                Some(name) => name.as_str(),
                None => return,
            }
        };
        if method == "POST"
            && !matches!(surface, "mcp" | "a2a")
            && (!surface.starts_with("ucp-") || surface == "ucp-profile")
        {
            return;
        }
        let method = method.to_string();
        let marker = Arc::downgrade(&self.marker);
        let seen = |req: &Request| {
            req.extensions()
                .get::<Counted>()
                .is_some_and(|v| v.0.iter().any(|m| m.ptr_eq(&marker)))
        };
        if seen(r) || original.as_deref().is_some_and(seen) {
            return;
        }
        for request in std::iter::once(r).chain(original) {
            request
                .extensions_mut()
                .get_or_insert_default::<Counted>()
                .0
                .push(marker.clone());
        }
        let outcome = if (200..400).contains(&status) {
            "served"
        } else {
            "error"
        };
        let mut rows = self.totals.lock().unwrap_or_else(|e| e.into_inner());
        let hour = self.prune(&mut rows);
        let delta = AgentCount {
            hour,
            method,
            surface: surface.into(),
            outcome,
            count: 1,
        };
        if let Some(row) = rows.iter_mut().find(|v| {
            v.hour == hour
                && v.method == delta.method
                && v.surface == surface
                && v.outcome == outcome
        }) {
            row.count += 1
        } else {
            rows.push(delta.clone())
        }
        drop(rows);
        if let Some(sink) = &self.options.on_count {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| sink(delta)));
        }
    }
    pub fn snapshot(&self) -> Vec<AgentCount> {
        let mut rows = self.totals.lock().unwrap_or_else(|e| e.into_inner());
        self.prune(&mut rows);
        rows.clone()
    }
}

pub type DocumentRenderer = Arc<dyn Fn(Request) -> BoxFuture<'static, Response> + Send + Sync>;
#[derive(Default)]
pub struct PublicDocumentOptions {
    pub documents: Vec<String>,
    pub origins: Vec<String>,
    pub signals: BTreeMap<String, String>,
    pub render: Option<DocumentRenderer>,
}

pub struct PublicDocumentHandler {
    gateway: Arc<AgentGateway>,
    paths: HashMap<String, String>,
    allowed: HashSet<String>,
    signal: String,
    render: Option<DocumentRenderer>,
}
impl AgentGateway {
    /// Includes the tool card even when that document requires authorization.
    pub fn is_document(&self, path: &str) -> bool {
        if self.builtin_document(path) {
            return true;
        }
        let Some(path) = path
            .strip_prefix(&self.opts.base_path)
            .filter(|p| p.starts_with('/'))
        else {
            return false;
        };
        [Method::GET, Method::HEAD].iter().all(|verb| {
            self.match_route(verb, Self::fixed(path))
                .is_some_and(|r| r.2)
        })
    }
    pub(super) fn builtin_document(&self, path: &str) -> bool {
        let Some(path) = path.strip_prefix(&self.opts.base_path) else {
            return false;
        };
        match path.trim_end_matches('/') {
            "/agents" => self.opts.guides.agents,
            "/agents.md" => self.opts.guides.agents_markdown,
            "/llms.txt" => self.enabled("llmsTxt"),
            discovery::CATALOG => self.enabled("aiCatalog"),
            "/.well-known/agent-card.json" | "/.well-known/agent.json" => self.enabled("a2a"),
            discovery::TOOLS | "/mcp/server-card" | "/.well-known/mcp/server-card.json" => {
                self.enabled("aiCatalog") && self.enabled("mcp")
            }
            "/webmcp.js" => self.enabled("mcp"),
            _ => false,
        }
    }
    pub fn public_document_handler(
        self: &Arc<Self>,
        options: PublicDocumentOptions,
    ) -> GatewayResult<PublicDocumentHandler> {
        let mut paths = HashMap::new();
        for key in options.documents {
            let Some((_, path)) = DOCUMENT_PATHS
                .iter()
                .find(|(k, _)| *k == key && *k != "mcp-tool-card")
            else {
                return Err(GatewayError::internal(
                    "Expected an anonymous public document",
                ));
            };
            let path = self.path(path);
            if self.is_document(&path) {
                paths.insert(path, key);
            }
        }
        Ok(PublicDocumentHandler {
            gateway: self.clone(),
            paths,
            allowed: options.origins.into_iter().collect(),
            signal: crate::storefront::content_signal(&options.signals)
                .map_err(GatewayError::internal)?,
            render: options.render,
        })
    }
}
impl PublicDocumentHandler {
    /// Borrow a request without consuming its body. None means continue with normal host policies.
    pub fn handle<'a>(
        &'a self,
        request: &'a Request,
    ) -> impl Future<Output = Option<Response>> + Send + 'a {
        self.handle_parts(
            request.method(),
            request.uri(),
            request.headers(),
            request
                .extensions()
                .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                .copied(),
        )
    }
    async fn handle_parts(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        remote: Option<axum::extract::ConnectInfo<std::net::SocketAddr>>,
    ) -> Option<Response> {
        if !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
            return None;
        }
        let path = uri.path();
        let key = self.paths.get(path)?;
        let deny = || {
            let mut r = empty(403);
            set(r.headers_mut(), "cache-control", "no-store");
            set(r.headers_mut(), "vary", "Origin");
            Some(r)
        };
        let any = self.allowed.contains("*");
        let origin = header(headers, "origin");
        if headers.get_all("origin").iter().count() > 1
            || headers.get("origin").is_some_and(|v| v.to_str().is_err())
            || !origin.is_empty() && !any && !self.allowed.contains(origin)
        {
            return deny();
        }
        let fields: &[&str] = if key == "a2a-card" {
            &["accept", "a2a-version"]
        } else {
            &["accept"]
        };
        let mut reply = if *method == Method::OPTIONS {
            let requested = links::values(headers, "access-control-request-method");
            let names = links::values(headers, "access-control-request-headers");
            if !matches!(requested.as_str(), "" | "GET" | "HEAD")
                || names
                    .split(',')
                    .map(str::trim)
                    .any(|s| !s.is_empty() && !fields.contains(&s.to_ascii_lowercase().as_str()))
            {
                return deny();
            }
            let mut r = empty(204);
            let h = r.headers_mut();
            for k in ["allow", "access-control-allow-methods"] {
                set(h, k, "GET, HEAD, OPTIONS")
            }
            set(h, "access-control-allow-headers", &fields.join(", "));
            set(h, "cache-control", "no-store");
            set(
                h,
                "vary",
                "Access-Control-Request-Method, Access-Control-Request-Headers",
            );
            r
        } else {
            let mut clean = axum::http::Request::builder()
                .method(Method::GET)
                .uri(format!(
                    "{}{}",
                    self.gateway.origin.origin().ascii_serialization(),
                    path
                ));
            for field in fields {
                let v = links::values(headers, field);
                if !v.is_empty() {
                    clean = clean.header(*field, v)
                }
            }
            let Ok(mut clean) = clean.body(Body::empty()) else {
                return deny();
            };
            let mut r = if let Some(render) = &self.render {
                render(clean).await
            } else {
                // Keep the caller's credentials and raw forwarding chain out
                // of the stripped request. Only the trusted final hop survives.
                if self
                    .gateway
                    .opts
                    .quota
                    .as_ref()
                    .and_then(|q| q.governance_settings())
                    .is_some_and(|(_, _, trust, _)| trust)
                    && let Some(peer) = RateLimiter::forwarded_host(headers)
                {
                    set(clean.headers_mut(), "x-forwarded-for", &peer);
                }
                if let Some(remote) = remote {
                    clean.extensions_mut().insert(remote);
                }
                self.gateway.handle(clean).await
            };
            let h = r.headers_mut();
            if [
                "set-cookie",
                "www-authenticate",
                "access-control-allow-credentials",
            ]
            .iter()
            .any(|k| h.contains_key(*k))
                || links::values(h, "vary").split(',').any(|s| {
                    matches!(
                        s.trim().to_ascii_lowercase().as_str(),
                        "authorization" | "cookie" | "x-api-key"
                    )
                })
            {
                return deny();
            }
            if key == "a2a-card" {
                discovery::vary(h, "Accept, A2A-Version")
            }
            if *method == Method::HEAD {
                head_only(&mut r);
            }
            r
        };
        let h = reply.headers_mut();
        if !self.signal.is_empty() && !h.contains_key("content-signal") {
            set(h, "content-signal", &self.signal)
        }
        h.remove("access-control-allow-private-network");
        h.remove("access-control-allow-origin");
        if any || !origin.is_empty() {
            set(
                h,
                "access-control-allow-origin",
                if any { "*" } else { origin },
            )
        }
        if !any {
            discovery::vary(h, "Origin")
        }
        let exposed = merge_vary(&[
            &links::values(h, "access-control-expose-headers"),
            "Content-Signal",
            "Link",
            "X-Markdown-Tokens",
        ]);
        set(h, "access-control-expose-headers", &exposed);
        Some(reply)
    }
}
