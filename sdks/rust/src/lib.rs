//! AgentGate Connect for Rust. Host native Axum gateways, private tool servers and independent Doctor checks.
#![forbid(unsafe_code)]

pub mod doctor;
pub mod efficiency;
pub mod gateway;
pub mod operations;
pub mod payments;
pub mod policy;
pub mod registry;
pub mod standalone;
pub mod state;
pub mod storefront;
pub mod testing;
pub mod transactions;
pub use gateway::AgentGateway;
mod http_body;
mod public_https;
pub use doctor::Doctor;

/// Crate and Doctor version. Hosts can set their own MCP server version in [`gateway::Options`].
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

use axum::{
    Router,
    extract::{Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use rmcp::{
    ServerHandler,
    handler::server::router::tool::{IntoToolRoute, ToolRouter},
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, sync::Arc};
use subtle::ConstantTimeEq;

/// Configuration errors contain no service credentials or handler inputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfigError(&'static str);
impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for ConfigError {}

fn valid_name(name: &str, max: usize, allowed: &str) -> bool {
    name.len() <= max
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || allowed.contains(c))
}

/// Use `Policy::public()` or `Policy::scoped(["inventory:read"])` on every tool.
#[derive(Clone)]
pub struct Policy {
    scopes: Option<Vec<String>>,
    read_only: bool,
}

impl Policy {
    /// Permit anonymous callers at the gateway.
    pub fn public() -> Self {
        Self {
            scopes: None,
            read_only: false,
        }
    }

    /// Require every listed scope. Empty, duplicate and wildcard scopes fail registration.
    pub fn scoped(scopes: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            scopes: Some(scopes.into_iter().map(Into::into).collect()),
            read_only: false,
        }
    }

    /// Supply an advisory hint for clients.
    #[must_use]
    pub fn read_only(mut self) -> Self {
        self.read_only = true;
        self
    }

    fn declaration(self) -> Result<Value, ConfigError> {
        let mut out = match self.scopes {
            None => json!({"public":true}),
            Some(items) => {
                if !(1..=64).contains(&items.len())
                    || items
                        .iter()
                        .enumerate()
                        .any(|(i, s)| !valid_name(s, 96, "._:-") || items[..i].contains(s))
                {
                    return Err(ConfigError("Expected unique explicit scopes"));
                }
                json!({"scopes":items})
            }
        };
        if self.read_only {
            out["annotations"] = json!({"readOnlyHint":true});
        }
        Ok(out)
    }
}

/// Register native `rmcp` functions, then export the source and build a private router.
#[derive(Clone)]
pub struct Connect {
    namespace: String,
    token_env: String,
    tool_router: ToolRouter<Self>,
    policies: BTreeMap<String, Value>,
    sealed: bool,
}

#[rmcp::tool_handler(router = self.tool_router)]
impl ServerHandler for Connect {}

impl Connect {
    /// Accept an environment variable name. No secret is needed during source generation.
    pub fn new(namespace: &str, token_env: &str) -> Result<Self, ConfigError> {
        let suffix = token_env.strip_prefix("AGENTGATE_").unwrap_or("");
        if !valid_name(namespace, 48, "_-")
            || namespace.contains("__")
            || !valid_name(suffix, 96, "_")
            || !suffix.as_bytes()[0].is_ascii_uppercase()
            || suffix.bytes().any(|c| c.is_ascii_lowercase())
        {
            return Err(ConfigError(
                "Invalid namespace or AGENTGATE_ environment variable name",
            ));
        }
        Ok(Self {
            namespace: namespace.into(),
            token_env: token_env.into(),
            tool_router: ToolRouter::new(),
            policies: BTreeMap::new(),
            sealed: false,
        })
    }

    /// Register a route and policy together. The route's MCP name is the manifest key.
    pub fn add<R, A>(&mut self, route: R, policy: Policy) -> Result<(), ConfigError>
    where
        R: IntoToolRoute<Self, A>,
    {
        let route = route.into_tool_route();
        let name = route.name();
        if self.sealed
            || self.policies.len() >= 128
            || !valid_name(name, 78, "_.-")
            || self.policies.contains_key(name)
        {
            return Err(ConfigError("Invalid, duplicate, excess or late tool"));
        }
        self.policies.insert(name.to_owned(), policy.declaration()?);
        self.tool_router.add_route(route);
        Ok(())
    }

    /// Seal registration and return the JSON source to review with the gateway configuration.
    pub fn source(&mut self, port: u16) -> Result<Value, ConfigError> {
        if port == 0 || self.policies.is_empty() {
            return Err(ConfigError("Expected a port and tools"));
        }
        self.sealed = true;
        Ok(json!({
            "namespace":self.namespace, "url":format!("http://127.0.0.1:{port}/mcp"),
            "allowLoopback":true, "tokenEnv":self.token_env, "tools":self.policies,
        }))
    }

    /// Serve /mcp through the official stateless transport. Keep this router on a private listener.
    pub fn into_router(self) -> Result<Router, ConfigError> {
        let key = env::var(&self.token_env).unwrap_or_default();
        self.router_with_key(&key)
    }

    fn router_with_key(self, key: &str) -> Result<Router, ConfigError> {
        let core = key.trim_end_matches('=');
        if self.policies.is_empty()
            || !(32..=2048).contains(&core.len())
            || key.len() - core.len() > 2
            || !core
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._~+/-".contains(c))
        {
            return Err(ConfigError("Expected tools and a service credential"));
        }
        let expected: Arc<[u8]> = format!("Bearer {key}").into_bytes().into();
        let service = StreamableHttpService::new(
            move || Ok(self.clone()),
            Arc::new(LocalSessionManager::default()),
            StreamableHttpServerConfig::default()
                .with_legacy_session_mode(false)
                .with_json_response(true),
        );
        Ok(Router::new()
            .route_service("/mcp", service)
            .route_layer(middleware::from_fn_with_state(expected, require_service)))
    }
}

async fn require_service(State(auth): State<Arc<[u8]>>, req: Request, next: Next) -> Response {
    if req.headers().contains_key(header::ORIGIN) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut values = req.headers().get_all(header::AUTHORIZATION).iter();
    let valid = values
        .next()
        .is_some_and(|value| bool::from(auth.ct_eq(value.as_bytes())));
    if !valid || values.next().is_some() {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[rmcp::tool]
    async fn ping() -> String {
        "pong".into()
    }

    #[test]
    fn explicit_access_and_immutable_export() {
        for name in ["", "a__b", "bad name"] {
            assert!(Connect::new(name, "AGENTGATE_TEST").is_err());
        }
        assert!(Connect::new("ok", "PATH").is_err());
        for scopes in [vec![], vec!["*"], vec!["a", "a"], vec![""]] {
            assert!(Policy::scoped(scopes).declaration().is_err());
        }
        let mut svc = Connect::new("bakery", "AGENTGATE_TEST").unwrap();
        assert_eq!(svc.get_info().server_info.version, VERSION);
        assert!(svc.source(8001).is_err());
        svc.add(
            (ping_tool_attr(), ping),
            Policy::scoped(["read"]).read_only(),
        )
        .unwrap();
        assert!(svc.add((ping_tool_attr(), ping), Policy::public()).is_err());
        assert!(svc.source(0).is_err());
        assert_eq!(
            svc.source(8001).unwrap()["tools"]["ping"],
            json!({"scopes":["read"],"annotations":{"readOnlyHint":true}})
        );
        assert!(svc.sealed);
        assert!(svc.router_with_key("short").is_err());
    }
}
