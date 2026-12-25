//! Public OAuth clients. Bind consent to the person and resource, then rotate
//! one-use refresh tickets against an atomic store shared by all workers.
use super::approval::random_token;
use super::*;
use crate::state::{SharedStore, StoreResult};
use base64::prelude::*;
use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use url::form_urlencoded;

pub(super) const PROTECTED: &str = "/.well-known/oauth-protected-resource";
const METADATA: &str = "/.well-known/oauth-authorization-server";
const DAY: i64 = 86_400_000;
const TIMEOUT: Duration = Duration::from_secs(5);

impl AgentGateway {
    pub(super) fn oauth_metadata_path(&self, path: &str) -> Option<String> {
        if self.opts.base_path.is_empty() {
            return None;
        }
        let doc = path.strip_suffix(&self.opts.base_path)?;
        match doc {
            PROTECTED
                if self.opts.oauth.is_some() || !self.opts.authorization_servers.is_empty() =>
            {
                Some(doc.into())
            }
            METADATA if self.opts.oauth.is_some() => Some(doc.into()),
            _ => None,
        }
    }
    pub(super) fn bearer_challenge(&self) -> String {
        let mut challenge = "Bearer realm=\"agentgate\"".to_string();
        if self.opts.oauth.is_some() || !self.opts.authorization_servers.is_empty() {
            challenge.push_str(&format!(
                ", resource_metadata=\"{}\"",
                self.absolute(PROTECTED)
            ));
        }
        challenge
    }
}
pub struct Authorization {
    pub client_id: String,
    pub client_name: Option<String>,
    pub redirect_uri: String,
    pub scopes: Vec<String>,
    pub request: Arc<HttpRequest>,
}
pub enum Decision {
    Deny,
    /// No subject means a per-grant identity with no refresh token.
    Allow {
        subject: Option<String>,
        scopes: Option<Vec<String>>,
    },
    Respond(Response),
}
pub struct Refresh {
    pub client_id: String,
    pub subject: String,
    pub scopes: Vec<String>,
}
pub type Authorize =
    Arc<dyn Fn(Authorization) -> BoxFuture<'static, StoreResult<Decision>> + Send + Sync>;
pub type Reauthorize = Arc<dyn Fn(Refresh) -> BoxFuture<'static, StoreResult<bool>> + Send + Sync>;
pub type MetadataFetcher =
    Arc<dyn Fn(String) -> BoxFuture<'static, StoreResult<Value>> + Send + Sync>;

#[derive(Clone)]
pub struct OAuthOptions {
    pub issuer: Option<String>,
    pub on_authorize: Option<Authorize>,
    pub on_refresh: Option<Reauthorize>,
    pub code_ttl: Duration,
    pub access_token_ttl: Duration,
    /// Set to zero to turn off refresh.
    pub refresh_token_ttl: Duration,
    pub refresh_family_ttl: Option<Duration>,
    pub allow_wildcard_scope: bool,
    pub allow_client_metadata_documents: bool,
    pub client_metadata_hosts: Option<Vec<String>>,
    /// Override only with a transport that enforces the public destination policy.
    pub fetch_metadata: Option<MetadataFetcher>,
}
impl Default for OAuthOptions {
    fn default() -> Self {
        Self {
            issuer: None,
            on_authorize: None,
            on_refresh: None,
            code_ttl: Duration::from_secs(300),
            access_token_ttl: Duration::from_secs(3600),
            refresh_token_ttl: Duration::from_secs(30 * 86400),
            refresh_family_ttl: None,
            allow_wildcard_scope: false,
            allow_client_metadata_documents: false,
            client_metadata_hosts: None,
            fetch_metadata: None,
        }
    }
}
struct Mount {
    issuer: String,
    base: String,
    prefix: String,
    audience: Vec<String>,
    scopes: Vec<String>,
    keys: Vec<([u8; 32], Principal)>,
}
pub struct OAuthServer {
    store: SharedStore,
    opts: OAuthOptions,
    mount: OnceLock<Mount>,
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn hash(raw: &str) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(raw.as_bytes()))
}
fn hash_parts(parts: Value) -> String {
    hash(&parts.to_string())
}
fn ttl(ms: i64) -> Option<Duration> {
    Some(Duration::from_millis(ms as u64))
}
fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect()
}
fn expires(row: &Value) -> i64 {
    row["expiresAt"].as_i64().unwrap_or_default()
}
fn error(name: &str) -> Response {
    if name == "temporarily_unavailable" {
        let mut response = json_response(503, json!({"error":name}));
        set(response.headers_mut(), "retry-after", "1");
        response
    } else if name == "invalid_client" {
        let mut res = json_response(401, json!({"error":name}));
        set(
            res.headers_mut(),
            "www-authenticate",
            "Basic realm=\"agentgate\"",
        );
        res
    } else {
        json_response(400, json!({"error":name}))
    }
}
struct Fields(Vec<(String, String)>);
impl Fields {
    fn parse(b: &[u8]) -> Self {
        Self(form_urlencoded::parse(b).into_owned().collect())
    }
    fn optional(&self, k: &str) -> Option<&str> {
        self.0
            .iter()
            .find_map(|(name, v)| (name == k).then_some(v.as_str()))
    }
    fn get(&self, k: &str) -> &str {
        self.optional(k).unwrap_or_default()
    }
    fn redirect(&self, uri: &str, name: &str, value: &str) -> Response {
        let Ok(mut u) = Url::parse(uri) else {
            return error("invalid_request");
        };
        let state = self.optional("state");
        let prior = u
            .query_pairs()
            .into_owned()
            .filter(|(k, _)| k != name && (state.is_none() || k != "state"))
            .collect::<Vec<_>>();
        u.set_query(None);
        u.query_pairs_mut()
            .extend_pairs(prior)
            .append_pair(name, value);
        if let Some(v) = state {
            u.query_pairs_mut().append_pair("state", v);
        }
        let mut res = empty(302);
        set(res.headers_mut(), "location", u.as_str());
        res
    }
}
fn redirects(doc: &Value) -> Option<Vec<String>> {
    let uris = strings(&doc["redirect_uris"]);
    if !(1..=5).contains(&uris.len()) {
        return None;
    }
    for raw in &uris {
        let u = Url::parse(raw).ok()?;
        if raw.len() > 2048
            || raw.chars().any(|c| c <= ' ' || c == '\\')
            || u.fragment().is_some()
            || u.host().is_none()
            || u.port() == Some(0)
            || !u.username().is_empty()
            || u.password().is_some()
            || !(u.scheme() == "https"
                || u.scheme() == "http"
                    && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
        {
            return None;
        }
    }
    Some(uris)
}
impl OAuthServer {
    pub(super) fn wildcard_scope(&self) -> bool {
        self.opts.allow_wildcard_scope
    }
    pub fn new(store: SharedStore, opts: OAuthOptions) -> StoreResult<Self> {
        if !store.take_is_atomic() {
            return Err("OAuth requires atomic consumption".into());
        }
        let family = opts.refresh_family_ttl.unwrap_or(opts.refresh_token_ttl);
        if opts.code_ttl.as_millis() == 0
            || opts.access_token_ttl.as_millis() == 0
            || !opts.refresh_token_ttl.is_zero()
                && (family.as_millis() == 0 || opts.refresh_token_ttl.as_millis() == 0)
            || [
                opts.code_ttl,
                opts.access_token_ttl,
                opts.refresh_token_ttl,
                family,
            ]
            .iter()
            .any(|d| d.as_millis() > i64::MAX as u128 / 2)
        {
            return Err("Invalid OAuth lifetime".into());
        }
        Ok(Self {
            store,
            opts,
            mount: OnceLock::new(),
        })
    }
    pub(super) fn mount(
        self: Arc<Self>,
        g: &mut AgentGateway,
        configured_url: &str,
    ) -> GatewayResult<()> {
        let base = format!("{configured_url}{}", g.opts.base_path);
        let issuer = self
            .opts
            .issuer
            .as_ref()
            .unwrap_or(&base)
            .trim_end_matches('/')
            .to_string();
        let mut audience = g
            .opts
            .audience
            .iter()
            .map(|s| s.trim_end_matches('/').to_owned())
            .collect::<Vec<_>>();
        if audience.is_empty() {
            audience.push(issuer.clone())
        }
        let mut scopes = vec![];
        for s in g.keys.iter().flat_map(|(_, p)| &p.scopes) {
            if !scopes.contains(s) {
                scopes.push(s.clone())
            }
        }
        if scopes.is_empty() {
            scopes.push("*".into())
        }
        let prefix = format!("oauth:{}:", hash(&issuer));
        self.mount
            .set(Mount {
                issuer,
                base,
                prefix,
                audience,
                scopes,
                keys: g.keys.clone(),
            })
            .map_err(|_| GatewayError::internal("Use a separate OAuth server per gateway"))?;
        for (method, path) in [
            (Method::GET, PROTECTED),
            (Method::GET, METADATA),
            (Method::POST, "/oauth/register"),
            (Method::GET, "/oauth/authorize"),
            (Method::POST, "/oauth/token"),
        ] {
            let server = self.clone();
            g.route(method, path, false, move |_, r, _| {
                let server = server.clone();
                async move {
                    let result = match path {
                        PROTECTED => {
                            return json_response(200, server.protected_resource_metadata());
                        }
                        METADATA => {
                            return json_response(200, server.authorization_server_metadata());
                        }
                        "/oauth/register" => server.register(&r).await,
                        "/oauth/authorize" => server.authorize(r).await,
                        _ => server.token(&r).await,
                    };
                    let mut res = result.unwrap_or_else(|_| error("temporarily_unavailable"));
                    set(res.headers_mut(), "cache-control", "no-store");
                    res
                }
            })?;
        }
        Ok(())
    }
    fn config(&self) -> &Mount {
        self.mount.get().expect("Mount the OAuth server first")
    }
    fn key(&self, kind: &str, ticket: &str) -> String {
        format!("{}grants2:{kind}:{}", self.config().prefix, hash(ticket))
    }
    fn can_refresh(&self, who: &Value) -> bool {
        !self.opts.refresh_token_ttl.is_zero()
            && (self.opts.on_authorize.is_none() || self.opts.on_refresh.is_some())
            && who["kind"] != "grant"
    }
    fn grants(&self) -> Value {
        if self.can_refresh(&Value::Null) {
            json!(["authorization_code", "refresh_token"])
        } else {
            json!(["authorization_code"])
        }
    }
    pub fn issuer(&self) -> &str {
        &self.config().issuer
    }
    pub fn audience(&self) -> &[String] {
        &self.config().audience
    }
    pub fn supported_scopes(&self) -> &[String] {
        &self.config().scopes
    }
    pub fn authorization_server_metadata(&self) -> Value {
        let base = &self.config().base;
        json!({"issuer":self.issuer(),"authorization_endpoint":format!("{base}/oauth/authorize"),
            "token_endpoint":format!("{base}/oauth/token"),"registration_endpoint":format!("{base}/oauth/register"),
            "response_types_supported":["code"],"grant_types_supported":self.grants(),
            "code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none"],
            "scopes_supported":self.supported_scopes()})
    }
    pub fn protected_resource_metadata(&self) -> Value {
        json!({"resource":self.audience()[0],"authorization_servers":[self.issuer()],
               "bearer_methods_supported":["header"],"scopes_supported":self.supported_scopes()})
    }
    pub async fn verify(&self, token: &str) -> StoreResult<Option<Principal>> {
        if !token.starts_with("agt_") || self.mount.get().is_none() {
            return Ok(None);
        }
        let Some(row) = self.store.get(&self.key("access", token)).await? else {
            return Ok(None);
        };
        if !strings(&row["audience"])
            .iter()
            .any(|v| self.audience().contains(v))
        {
            return Ok(None);
        }
        let Some(grant) = self
            .store
            .get(&self.key("family", str_field(&row, "family")))
            .await?
        else {
            return Ok(None);
        };
        if expires(&row).min(expires(&grant)) <= now() {
            return Ok(None);
        }
        let who = &grant["approver"];
        let id = format!(
            "oauth:{}",
            hash_parts(json!([
                self.issuer(),
                grant["clientId"],
                who["kind"],
                who["id"]
            ]))
        );
        Ok(Some(Principal {
            name: id.clone(),
            id,
            scopes: strings(&grant["scopes"]),
            anonymous: false,
            tenant: None,
        }))
    }
    fn client(&self, doc: &Value, id: &str, uris: Vec<String>) -> Value {
        let mut client = json!({"client_id":id,"redirect_uris":uris,"token_endpoint_auth_method":"none",
            "grant_types":self.grants(),"response_types":["code"]});
        if let Some(name) = doc["client_name"].as_str() {
            client["client_name"] = json!(name)
        }
        client
    }
    async fn register(&self, r: &HttpRequest) -> StoreResult<Response> {
        if r.body.len() > 65_536 {
            return Ok(error("invalid_client_metadata"));
        }
        let Ok(doc) = serde_json::from_slice::<Value>(&r.body) else {
            return Ok(error("invalid_client_metadata"));
        };
        if doc
            .get("client_name")
            .is_some_and(|n| n.as_str().is_none_or(|v| v.chars().count() > 200))
        {
            return Ok(error("invalid_client_metadata"));
        }
        let Some(uris) = redirects(&doc) else {
            return Ok(error("invalid_redirect_uri"));
        };
        let prefix = &self.config().prefix;
        let slot = self
            .store
            .incr(&format!("{prefix}registrations"), None)
            .await?
            % 1000;
        let mut client = self.client(&doc, &format!("agc_{slot}_{}", random_token(32)?), uris);
        let output = client.clone();
        client["registeredAt"] = json!(now());
        if !self
            .store
            .add(&format!("{prefix}client:{slot}"), client, ttl(DAY))
            .await?
        {
            let mut res = json_response(429, json!({"error":"temporarily_unavailable"}));
            set(res.headers_mut(), "retry-after", "60");
            return Ok(res);
        }
        Ok(json_response(201, output))
    }

    fn allowed_url(&self, id: &str) -> Option<Url> {
        if !self.opts.allow_client_metadata_documents || id.contains('\\') {
            return None;
        }
        let u = Url::parse(id).ok()?;
        if u.scheme() != "https"
            || u.fragment().is_some()
            || !u.username().is_empty()
            || u.password().is_some()
        {
            return None;
        }
        let host = u.host_str()?.trim_end_matches('.');
        if host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || self
                .opts
                .client_metadata_hosts
                .as_ref()
                .is_some_and(|all| !all.iter().any(|h| h.eq_ignore_ascii_case(host)))
        {
            return None;
        }
        match u.host()? {
            url::Host::Ipv4(ip) if !crate::public_https::allowed(ip.into()) => None,
            url::Host::Ipv6(ip) if !crate::public_https::allowed(ip.into()) => None,
            _ => Some(u),
        }
    }
    async fn fetch(&self, id: &str, u: Url) -> Option<Value> {
        if let Some(fetch) = &self.opts.fetch_metadata {
            return fetch(id.to_owned())
                .await
                .ok()
                .filter(|v| v.to_string().len() <= 65536);
        }
        let client = crate::public_https::client(&u, TIMEOUT).await?;
        let mut r = client
            .get(u)
            .header("accept", "application/json")
            .send()
            .await
            .ok()?;
        if !r.status().is_success() || r.content_length().is_some_and(|n| n > 65536) {
            return None;
        }
        let mut body = Vec::new();
        while let Some(chunk) = r.chunk().await.ok()? {
            if body.len() + chunk.len() > 65536 {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).ok()
    }
    async fn lookup(&self, id: &str) -> StoreResult<Result<(String, Value), &'static str>> {
        let prefix = &self.config().prefix;
        let slot = id
            .strip_prefix("agc_")
            .and_then(|s| s.split_once('_'))
            .map(|p| p.0)
            .filter(|n| n.len() <= 3 && n.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u32>().ok());
        let url = self.allowed_url(id);
        let key = if let Some(n) = slot {
            format!("{prefix}client:{n}")
        } else if url.is_some() {
            let index = u32::from_be_bytes(Sha256::digest(id.as_bytes())[..4].try_into()?) % 1000;
            format!("{prefix}metadata:{index}")
        } else {
            return Ok(Err("invalid_client"));
        };
        if let Some(client) = self.store.get(&key).await?
            && client["client_id"] == id
            && client["registeredAt"].as_i64().unwrap_or_default() + DAY > now()
        {
            return Ok(Ok((key, client)));
        }
        let Some(u) = url else {
            return Ok(Err("invalid_client"));
        };
        let Ok(Some(doc)) = tokio::time::timeout(TIMEOUT, self.fetch(id, u)).await else {
            return Ok(Err("temporarily_unavailable"));
        };
        if doc["client_id"] != id {
            return Ok(Err("invalid_client"));
        }
        let Some(uris) = redirects(&doc) else {
            return Ok(Err("invalid_redirect_uri"));
        };
        let mut client = self.client(&doc, id, uris);
        client["registeredAt"] = json!(now());
        self.store.set(&key, client.clone(), ttl(DAY)).await?;
        Ok(Ok((key, client)))
    }
    fn binding(&self, fields: &Fields, allowed: Option<&Value>) -> Option<Vec<String>> {
        let prior = allowed
            .map(strings)
            .unwrap_or_else(|| self.audience().to_vec());
        let mut requested = Vec::new();
        for (_, v) in fields.0.iter().filter(|(k, _)| k == "resource") {
            let v = v.trim_end_matches('/').to_string();
            if !prior.contains(&v) || !self.audience().contains(&v) {
                return None;
            }
            requested.push(v)
        }
        Some(if requested.is_empty() {
            prior
        } else {
            requested
        })
    }
    async fn authorize(&self, r: Arc<HttpRequest>) -> StoreResult<Response> {
        let fields = Fields::parse(r.uri.query().unwrap_or_default().as_bytes());
        let id = fields.get("client_id");
        let (key, client) = match self.lookup(id).await? {
            Ok(v) => v,
            Err(name) => return Ok(error(name)),
        };
        let uri = fields.get("redirect_uri");
        if !strings(&client["redirect_uris"]).iter().any(|v| v == uri) {
            return Ok(error("invalid_request"));
        }
        let used = hash_parts(json!([id, client["registeredAt"], client["redirect_uris"]]));
        let used_key = format!("{key}:used");
        let known = self
            .store
            .get(&used_key)
            .await?
            .as_ref()
            .is_some_and(|v| v == &used);
        let denied = |reason: &str| {
            if known {
                fields.redirect(uri, "error", reason)
            } else {
                text(
                    400,
                    "text/html",
                    format!(
                        "<!doctype html><title>Authorization error</title><h1>Authorization error</h1><p>{}</p>",
                        discovery::esc(reason)
                    ),
                )
            }
        };
        if fields.get("response_type") != "code" {
            return Ok(denied("unsupported_response_type"));
        }
        let challenge = fields.get("code_challenge");
        if challenge.is_empty() || fields.get("code_challenge_method") != "S256" {
            return Ok(denied("invalid_request"));
        }
        let Some(audience) = self.binding(&fields, None) else {
            return Ok(denied("invalid_target"));
        };
        let supported = self.supported_scopes();
        let mut scopes = fields
            .optional("scope")
            .map(|raw| {
                raw.split_whitespace()
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_else(|| supported.to_vec());
        scopes.retain(|s| supported.contains(s) && (s != "*" || self.opts.allow_wildcard_scope));
        let who = if let Some(consent) = &self.opts.on_authorize {
            let request = Authorization {
                client_id: id.into(),
                client_name: client["client_name"].as_str().map(str::to_owned),
                redirect_uri: uri.into(),
                scopes: scopes.clone(),
                request: r,
            };
            match consent(request).await? {
                Decision::Deny => return Ok(denied("access_denied")),
                Decision::Respond(res) => return Ok(res),
                Decision::Allow {
                    subject,
                    scopes: grants,
                } => {
                    if let Some(subset) = grants {
                        scopes.retain(|s| subset.contains(s))
                    }
                    match subject {
                        Some(sub) if !sub.trim().is_empty() => json!({"kind":"subject","id":sub}),
                        None => json!({"kind":"grant","id":random_token(32)?}),
                        _ => return Ok(denied("access_denied")),
                    }
                }
            }
        } else {
            let keys = &self.config().keys;
            if keys.is_empty() {
                return Ok(denied("access_denied"));
            }
            let h: [u8; 32] = Sha256::digest(credential(&r.headers).as_bytes()).into();
            let Some((_, p)) = keys.iter().find(|(k, _)| bool::from(h.ct_eq(k))) else {
                let mut out = json_response(401, json!({"error":"unauthorized"}));
                set(
                    out.headers_mut(),
                    "www-authenticate",
                    &format!(
                        "Bearer realm=\"agentgate\", resource_metadata=\"{}{PROTECTED}\"",
                        self.config().base
                    ),
                );
                return Ok(out);
            };
            if !p.has(&scopes) {
                return Ok(denied("invalid_scope"));
            }
            json!({"kind":"key","id":BASE64_URL_SAFE_NO_PAD.encode(h)})
        };
        if scopes.is_empty() {
            return Ok(denied("invalid_scope"));
        }
        let code = format!("agcode_{}", random_token(32)?);
        let lifetime = self.opts.code_ttl;
        self.store.set(&self.key("code",&code),json!({"clientId":id,"redirectUri":uri,"approver":who,
            "codeChallenge":challenge,"scopes":scopes,"audience":audience,"expiresAt":now()+lifetime.as_millis() as i64}),Some(lifetime)).await?;
        let left = client["registeredAt"].as_i64().unwrap_or_default() + DAY - now();
        if left > 0 {
            self.store.set(&used_key, json!(used), ttl(left)).await?
        }
        Ok(fields.redirect(uri, "code", &code))
    }
    async fn authorized(&self, grant: &Value, rotating: bool) -> StoreResult<bool> {
        let id = str_field(grant, "clientId");
        let client = match self.lookup(id).await? {
            Ok((_, client)) => client,
            Err("temporarily_unavailable") => return Err("OAuth metadata unavailable".into()),
            Err(_) => return Ok(false),
        };
        let scopes = strings(&grant["scopes"]);
        if !strings(&client["redirect_uris"])
            .iter()
            .any(|v| v == str_field(grant, "redirectUri"))
            || scopes.is_empty()
            || scopes.iter().any(|v| {
                !self.supported_scopes().contains(v) || v == "*" && !self.opts.allow_wildcard_scope
            })
        {
            return Ok(false);
        }
        let who = &grant["approver"];
        let subject = str_field(who, "id");
        if who["kind"] == "key" {
            return Ok(self.opts.on_authorize.is_none()
                && self.config().keys.iter().any(|(raw, p)| {
                    bool::from(
                        BASE64_URL_SAFE_NO_PAD
                            .encode(raw)
                            .as_bytes()
                            .ct_eq(subject.as_bytes()),
                    ) && p.has(&scopes)
                }));
        }
        if self.opts.on_authorize.is_none() {
            return Ok(false);
        }
        if !rotating {
            return Ok(true);
        }
        if let Some(refresh) = &self.opts.on_refresh
            && who["kind"] == "subject"
        {
            return refresh(Refresh {
                client_id: id.into(),
                subject: subject.into(),
                scopes,
            })
            .await;
        }
        Ok(false)
    }

    async fn token(&self, r: &HttpRequest) -> StoreResult<Response> {
        if !header(&r.headers, "content-type")
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .eq_ignore_ascii_case("application/x-www-form-urlencoded")
        {
            return Ok(error("invalid_request"));
        }
        let q = Fields::parse(&r.body);
        let client = q.get("client_id");
        let (family, grant, bound) = match q.get("grant_type") {
            "authorization_code" => {
                let Some(code) = self.store.take(&self.key("code", q.get("code"))).await? else {
                    return Ok(error("invalid_grant"));
                };
                let verifier = q.get("code_verifier");
                if expires(&code) <= now()
                    || code["approver"].is_null()
                    || code["clientId"] != client
                    || code["redirectUri"] != q.get("redirect_uri")
                    || !(43..=128).contains(&verifier.len())
                    || !bool::from(
                        hash(verifier)
                            .as_bytes()
                            .ct_eq(str_field(&code, "codeChallenge").as_bytes()),
                    )
                {
                    return Ok(error("invalid_grant"));
                }
                let Some(bound) = self.binding(&q, Some(&code["audience"])) else {
                    return Ok(error("invalid_target"));
                };
                if !self.authorized(&code, false).await? || expires(&code) <= now() {
                    return Ok(error("invalid_grant"));
                }
                let family = random_token(32)?;
                let duration = if self.can_refresh(&code["approver"]) {
                    self.opts
                        .refresh_family_ttl
                        .unwrap_or(self.opts.refresh_token_ttl)
                } else {
                    self.opts.access_token_ttl
                };
                let grant = json!({"clientId":client,"redirectUri":code["redirectUri"],"approver":code["approver"],
                    "scopes":code["scopes"],"expiresAt":now()+duration.as_millis() as i64});
                self.store
                    .set(&self.key("family", &family), grant.clone(), Some(duration))
                    .await?;
                (family, grant, bound)
            }
            "refresh_token" => {
                let ticket = q.get("refresh_token");
                let Some(row) = self.store.get(&self.key("refresh", ticket)).await? else {
                    return Ok(error("invalid_grant"));
                };
                let family = str_field(&row, "family").to_owned();
                let family_key = self.key("family", &family);
                let Some(grant) = self.store.get(&family_key).await? else {
                    return Ok(error("invalid_grant"));
                };
                if expires(&grant) <= now() || grant["clientId"] != client {
                    return Ok(error("invalid_grant"));
                }
                // Do not consume a valid ticket on a correctable target mismatch
                // or a transient metadata/authorization provider outage.
                let Some(bound) = self.binding(&q, Some(&row["audience"])) else {
                    return Ok(error("invalid_target"));
                };
                let authorized = self.can_refresh(&grant["approver"])
                    && expires(&row) > now()
                    && self.authorized(&grant, true).await?;
                if self
                    .store
                    .take(&self.key("redeem", ticket))
                    .await?
                    .is_none()
                    || !authorized
                    || expires(&row) <= now()
                {
                    self.store.delete(&family_key).await?;
                    return Ok(error("invalid_grant"));
                }
                (family, grant, bound)
            }
            _ => return Ok(error("unsupported_grant_type")),
        };
        let issued = now();
        let left = expires(&grant) - issued;
        if left <= 0 {
            return Ok(error("invalid_grant"));
        }
        let duration = left.min(self.opts.access_token_ttl.as_millis() as i64);
        let link = |ms: i64| json!({"family":family,"audience":bound,"expiresAt":issued+ms});
        let access = format!("agt_{}", random_token(32)?);
        self.store
            .set(&self.key("access", &access), link(duration), ttl(duration))
            .await?;
        let mut data = json!({"access_token":access,"token_type":"Bearer","expires_in":duration/1000,
            "scope":strings(&grant["scopes"]).join(" ")});
        if self.can_refresh(&grant["approver"]) {
            let refresh = format!("agr_{}", random_token(32)?);
            let ticket = left.min(self.opts.refresh_token_ttl.as_millis() as i64);
            // Keep the link after redemption to invalidate the family on replay.
            self.store
                .set(&self.key("refresh", &refresh), link(ticket), ttl(left))
                .await?;
            self.store
                .set(&self.key("redeem", &refresh), json!(true), ttl(ticket))
                .await?;
            data["refresh_token"] = json!(refresh);
        }
        let mut out = json_response(200, data);
        set(out.headers_mut(), "pragma", "no-cache");
        Ok(out)
    }
}
