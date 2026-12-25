//! Run a version 1 Connect declaration with a native Rust gateway.
//! Only operator-owned local JSON can select sources, methods or privileges.
mod openapi;
mod starter;
pub use starter::PortableStarter;

use crate::{
    doctor::decode_object,
    gateway::{federation::*, *},
    public_https,
};
use axum::response::{Html, IntoResponse};
use regex::Regex;
use reqwest::{Client, Request, Response};
use serde_json::{Map, Value, json};
use std::{collections::HashSet, env, fs, io::Read, path::Path, sync::Arc, time::Duration};
use url::{Host, Url};

const LIMIT: usize = 1 << 20;
type Object = Map<String, Value>;

fn invalid() -> GatewayError {
    GatewayError::internal("Invalid Connect declaration or upstream reply")
}
fn check(condition: bool) -> GatewayResult<()> {
    condition.then_some(()).ok_or_else(invalid)
}
fn matches(value: &str, pattern: &str) -> bool {
    Regex::new(pattern)
        .expect("static Connect pattern")
        .is_match(value)
}
fn object<'a>(v: &'a Value, keys: &str) -> GatewayResult<&'a Object> {
    let o = v
        .as_object()
        .ok_or_else(|| GatewayError::input("Expected a configuration object."))?;
    check(
        keys.is_empty()
            || o.keys()
                .all(|key| keys.split_whitespace().any(|s| key == s)),
    )
    .map_err(|_| GatewayError::input("Unknown field in configuration."))?;
    Ok(o)
}
fn array<'a>(v: &'a Value, key: &str) -> GatewayResult<&'a [Value]> {
    match v.get(key) {
        None => Ok(&[]),
        Some(Value::Array(a)) if a.len() <= 64 => Ok(a),
        _ => Err(invalid()),
    }
}
fn text<'a>(v: &'a Value, max: usize, pattern: &str) -> GatewayResult<&'a str> {
    let s = v.as_str().ok_or_else(invalid)?;
    check(
        !s.is_empty()
            && s.trim() == s
            && s.encode_utf16().count() <= max
            && !s.bytes().any(|c| c < 32 || c == 127)
            && (pattern.is_empty() || matches(s, pattern)),
    )?;
    Ok(s)
}
fn optional(o: &Value, k: &str, max: usize) -> GatewayResult<String> {
    o.get(k)
        .map(|v| text(v, max, "").map(str::to_owned))
        .transpose()
        .map(Option::unwrap_or_default)
}
fn number(o: &Value, k: &str, max: u64, fallback: u64) -> GatewayResult<u64> {
    let n = o
        .get(k)
        .map_or(Some(fallback as f64), Value::as_f64)
        .ok_or_else(invalid)?;
    check(n.fract() == 0.0 && n >= 1.0 && n <= max as f64)?;
    Ok(n as u64)
}
fn list(o: &Value, key: &str) -> GatewayResult<Vec<String>> {
    let mut set = HashSet::new();
    let mut result = vec![];
    for item in array(o, key)? {
        let s = if key == "scopes" {
            text(item, 96, "^[a-zA-Z0-9][a-zA-Z0-9._:-]*$")?
        } else {
            text(item, 128, "")?
        };
        check(set.insert(s))?;
        result.push(s.into());
    }
    check(!result.is_empty())?;
    Ok(result)
}
fn read(path: &Path) -> GatewayResult {
    let unreadable =
        || GatewayError::input("Expected a readable, regular configuration file of up to 1 MiB.");
    let info = fs::symlink_metadata(path).map_err(|_| unreadable())?;
    check(info.is_file() && info.len() <= LIMIT as u64).map_err(|_| unreadable())?;
    let mut data = Vec::new();
    fs::File::open(path)
        .map_err(|_| unreadable())?
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| unreadable())?;
    check(data.len() <= LIMIT).map_err(|_| unreadable())?;
    decode_object(&data).ok_or_else(|| GatewayError::input("Expected a valid UTF-8 JSON object."))
}
fn address(value: &Value, site: bool) -> GatewayResult<Url> {
    let s = text(value, 2048, "")?;
    check(matches(s, r"(?i)^https?://[^/?#@\\\s*%]+(?:/|$)") && !matches(s, r"[?#\\\s]"))?;
    let u = Url::parse(s).map_err(|_| invalid())?;
    check(
        u.username().is_empty()
            && u.password().is_none()
            && u.port() != Some(0)
            && (!site || u.path() == "/"),
    )?;
    if u.scheme() == "http" {
        check(
            matches!(u.host_str(), Some("127.0.0.1" | "[::1]"))
                || site && u.host_str() == Some("localhost"),
        )?;
    } else if !site {
        check(match u.host().ok_or_else(invalid)? {
            Host::Ipv4(ip) => public_https::allowed(ip.into()),
            Host::Ipv6(ip) => public_https::allowed(ip.into()),
            Host::Domain(host) => host.trim_end_matches('.') != "localhost",
        })?;
    }
    Ok(u)
}
fn access(o: &Value, keys: &[ApiKey]) -> GatewayResult<()> {
    if let Some(public) = o.get("public") {
        return check(public == true && o.get("scopes").is_none());
    }
    let required = list(o, "scopes")?;
    check(
        keys.iter()
            .any(|client| required.iter().all(|s| client.scopes.contains(s))),
    )
}
fn policies<'a>(o: &'a Value, keys: &[ApiKey]) -> GatewayResult<&'a Object> {
    let map = object(o, "")?;
    check((1..=128).contains(&map.len()))?;
    let valid = Regex::new("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,77}$").unwrap();
    for (name, p) in map {
        check(valid.is_match(name))?;
        object(p, "public scopes annotations")?;
        access(p, keys)?;
        if let Some(hints) = p.get("annotations") {
            check(
                object(
                    hints,
                    "readOnlyHint destructiveHint idempotentHint openWorldHint",
                )?
                .values()
                .all(Value::is_boolean),
            )?;
        }
    }
    Ok(map)
}

#[derive(Clone)]
struct Source {
    name: String,
    url: Url,
    token: Option<String>,
    timeout: u64,
}
impl Source {
    async fn send(&self, mut request: Request) -> GatewayResult<Response> {
        let target = request.url();
        check(
            target.origin() == self.url.origin()
                && target.username().is_empty()
                && target.password().is_none()
                && target.fragment().is_none(),
        )?;
        let per = Duration::from_millis(self.timeout);
        let client = if self.url.scheme() == "https" {
            public_https::client(target, per)
                .await
                .ok_or_else(invalid)?
        } else {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(per)
                .build()
                .map_err(|_| invalid())?
        };
        request.headers_mut().entry("user-agent").or_insert(
            reqwest::header::HeaderValue::from_static(crate::http_body::USER_AGENT),
        );
        if let Some(token) = &self.token {
            let mut h = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| invalid())?;
            h.set_sensitive(true);
            request.headers_mut().insert("authorization", h);
        }
        client.execute(request).await.map_err(|_| invalid())
    }
    fn federated(self, o: &Value) -> FederationSource {
        let mut config = o.clone();
        if let Some(m) = config.as_object_mut() {
            m.remove("tokenEnv");
        }
        config["timeoutMs"] = self.timeout.into();
        config["url"] = json!(self.url.as_str());
        let mut peer = FederationSource::new(config);
        peer.transport = Some(Arc::new(move |r| {
            let src = self.clone();
            Box::pin(async move { src.send(r).await })
        }));
        peer
    }
}
struct Validation {
    offline: bool,
    secrets: HashSet<String>,
    namespaces: HashSet<String>,
}
impl Validation {
    fn secret(&mut self, v: &Value) -> GatewayResult<String> {
        let name = text(v, 128, "^AGENTGATE_[A-Z][A-Z0-9_]{0,95}$")?;
        let missing = || GatewayError::input(format!("Missing or invalid credential in {name}."));
        let token = if self.offline {
            format!("offline-configuration-validation-{name}")
        } else {
            env::var(name).map_err(|_| missing())?
        };
        check(
            matches(&token, "^[A-Za-z0-9._~+/-]{32,2048}={0,2}$")
                && self.secrets.insert(token.clone()),
        )
        .map_err(|_| missing())?;
        Ok(token)
    }
    fn source(&mut self, o: &Value, fields: &str) -> GatewayResult<Source> {
        object(
            o,
            &format!("namespace url tokenEnv timeoutMs allowLoopback {fields}"),
        )?;
        let name = text(&o["namespace"], 48, r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")?;
        check(!name.contains("__") && self.namespaces.insert(name.into())).map_err(|_| {
            GatewayError::input("Expected a unique namespace without double underscores.")
        })?;
        let url = address(&o["url"], false)
            .map_err(|_| GatewayError::input("Expected a permitted upstream URL."))?;
        check(
            o.get("allowLoopback").map_or(Some(false), Value::as_bool)
                == Some(url.scheme() == "http"),
        )
        .map_err(|_| {
            GatewayError::input("Use allowLoopback only for an explicit HTTP loopback URL.")
        })?;
        Ok(Source {
            name: name.into(),
            url,
            token: o.get("tokenEnv").map(|v| self.secret(v)).transpose()?,
            timeout: number(o, "timeoutMs", 60000, 10000)?,
        })
    }
}

/// Validated local settings, distinct from live credentials and discovery checks.
pub struct ConnectPlan {
    pub port: u16,
    offline: bool,
    options: Options,
    federation: FederationOptions,
    api: Vec<ImportedTool>,
}
impl ConnectPlan {
    /// Offline mode checks selected policies and local files without reading credentials.
    pub fn load(path: &Path, offline: bool) -> GatewayResult<Self> {
        let cfg = read(path)?;
        let adjacent = |v: &Value| {
            read(&path.with_file_name(text(v, 125, r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json$")?))
        };
        object(
            &cfg,
            "version site clients rateLimit instructions mcp a2a openapi",
        )?;
        number(&cfg, "version", 1, 0)
            .map_err(|_| GatewayError::input("Expected Connect version 1."))?;
        let site = &cfg["site"];
        object(site, "name url description")?;
        let url = address(&site["url"], true)
            .map_err(|_| GatewayError::input("Expected site.url to contain a valid origin."))?;
        let mut options = Options::site(
            text(&site["name"], 128, "")?,
            url.origin().ascii_serialization(),
        );
        options.description = optional(site, "description", 1024)?;
        options.instructions = optional(&cfg, "instructions", 4096)?;
        options.guides = Guides {
            agents: true,
            agents_markdown: true,
            llms_txt: true,
            tokens: true,
            ..Default::default()
        };
        options.web_mcp = json!({"credentials":"omit"});
        let limits = &cfg["rateLimit"];
        if cfg.get("rateLimit").is_some() {
            object(limits, "max windowMs trustProxy")?;
            check(limits.get("trustProxy").is_none_or(Value::is_boolean))?;
        }
        options.quota = Some(Arc::new(
            RateLimiter::new(
                number(limits, "max", 1_000_000, 120)? as i64,
                Duration::from_millis(number(limits, "windowMs", 86_400_000, 60000)?),
            )?
            .trust_proxy(limits["trustProxy"] == true),
        ));
        let mut validation = Validation {
            offline,
            secrets: HashSet::new(),
            namespaces: HashSet::new(),
        };
        let mut clients = HashSet::new();
        for client in array(&cfg, "clients")? {
            object(client, "name keyEnv scopes")?;
            let name = text(&client["name"], 128, "")?;
            check(clients.insert(name))?;
            options.keys.push(ApiKey {
                key: validation.secret(&client["keyEnv"])?,
                name: Some(name.into()),
                scopes: list(client, "scopes")?,
            });
        }
        let mut federation = FederationOptions::default();
        let mut api = Vec::new();
        for entry in array(&cfg, "mcp")? {
            let file;
            let o = if entry.is_string() {
                file = adjacent(entry)?;
                &file
            } else {
                entry
            };
            let src = validation.source(o, "tools protocolVersion")?;
            policies(&o["tools"], &options.keys)?;
            federation.mcp.push(src.federated(o));
        }
        for o in array(&cfg, "a2a")? {
            let src = validation.source(o, "skills cardUrl version public scopes")?;
            list(o, "skills")?;
            access(o, &options.keys)?;
            if let Some(v) = o.get("cardUrl") {
                check(!text(v, 512, r"^/[a-zA-Z0-9._/-]+$")?.starts_with("//"))?;
            }
            federation.a2a.push(src.federated(o));
        }
        for o in array(&cfg, "openapi")? {
            let src = validation.source(o, "document operations")?;
            let selected = policies(&o["operations"], &options.keys)?;
            api.extend(openapi::import(&adjacent(&o["document"])?, src, selected)?);
        }
        check(!validation.namespaces.is_empty())
            .map_err(|_| GatewayError::input("Specify at least one MCP, A2A or OpenAPI source."))?;
        if federation.mcp.is_empty() && api.is_empty() {
            options.disabled.push("mcp".into());
        }
        if federation.a2a.is_empty() {
            options.disabled.push("a2a".into());
        }
        plan_federation(&options, &federation, &json!({"deployment":"connect"}))?;
        Ok(Self {
            port: url.port().unwrap_or(3000),
            offline,
            options,
            federation,
            api,
        })
    }
    /// Register the exact local listener while advertising the configured public site.
    pub fn with_listener(mut self, endpoint: std::net::SocketAddr) -> Self {
        local_listener(&mut self.options, endpoint);
        self
    }
    /// Discover every selected source. Errors prevent the service from starting.
    pub async fn gateway(self) -> GatewayResult<AgentGateway> {
        check(!self.offline)?;
        let mcp = !self.federation.mcp.is_empty() || !self.api.is_empty();
        let a2a = !self.federation.a2a.is_empty();
        let mut gateway = create_federated_gateway(self.options, self.federation).await?;
        for tool in self.api {
            tool.register(&mut gateway)?;
        }
        add_home(&mut gateway, mcp, a2a)?;
        Ok(gateway)
    }
}

fn local_listener(o: &mut Options, endpoint: std::net::SocketAddr) {
    if endpoint.ip().is_loopback() {
        for host in [
            endpoint.to_string(),
            format!("localhost:{}", endpoint.port()),
        ] {
            if endpoint.port() == 80 {
                o.allowed_hosts.push(host.trim_end_matches(":80").into());
            }
            o.origins
                .push(format!("http://{host}").trim_end_matches(":80").into());
            o.allowed_hosts.push(host);
        }
    }
}

pub(crate) fn add_home(gateway: &mut AgentGateway, mcp: bool, a2a: bool) -> GatewayResult<()> {
    gateway.document("/",false,move|g,r,_|async move{
        let page=Page{absolute:true,markdown_url:Some("/agents.md".into()),..Default::default()};
        let mut response=if prefers_markdown(r.headers.get("accept").and_then(|s|s.to_str().ok()).unwrap_or("")){
            markdown_page(g.agents_markdown(false),true)
        }else{
            let Ok(mut head)=g.head_tags(&page) else{return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response()};
            let mut links=r#"<a href="/agents">Agent guide</a> · "#.to_string();
            if mcp{
                head.push_str(r#"<script defer src="/webmcp.js"></script>"#);
                links.push_str(r#"<a href="/mcp">MCP endpoint</a> · <a href="/mcp/server-card">MCP connection card</a> · <a href="/.well-known/mcp-server-card.json">MCP tool card</a> · "#);
            }
            if a2a{links.push_str(r#"<a href="/.well-known/agent-card.json">A2A agent card</a> · "#);}
            Html(g.agents_page().replacen("</head>",&format!("{head}\n</head>"),1)
                .replacen("<footer>",&format!("<footer>{links}"),1)).into_response()
        };
        if g.discovery_headers(response.headers_mut(),&page).is_err(){
            return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        response
    })?;
    Ok(())
}
