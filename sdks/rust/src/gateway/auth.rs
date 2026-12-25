//! Bearer authenticators with bounded provider reads and explicit issuer and audience checks.
use super::*;
use base64::prelude::*;
use futures_util::future::Shared;
use jsonwebtoken::{Algorithm, DecodingKey};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

pub const JWT_ALGORITHMS: [&str; 10] = [
    "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA",
];

#[derive(Clone, Default)]
pub struct ClaimsOptions {
    pub audience: Vec<String>,
    pub allow_any_audience: bool,
    pub name_claim: Option<String>,
    pub scopes_claim: Option<String>,
}
impl ClaimsOptions {
    fn validate(&self) -> GatewayResult<()> {
        if (!self.allow_any_audience && self.audience.is_empty())
            || self.audience.iter().any(String::is_empty)
        {
            return Err(GatewayError::internal(
                "supply an audience or allow_any_audience",
            ));
        }
        Ok(())
    }
    fn accepts(&self, claim: &Value) -> bool {
        let matches = |v: &Value| {
            v.as_str()
                .is_some_and(|s| self.audience.iter().any(|a| a == s))
        };
        self.allow_any_audience
            || matches(claim)
            || claim.as_array().is_some_and(|arr| arr.iter().any(matches))
    }
    fn principal(&self, id: String, doc: &Value) -> Principal {
        let name = self
            .name_claim
            .as_deref()
            .into_iter()
            .chain(["name", "username", "sub"])
            .map(|k| str_field(doc, k))
            .find(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_owned();
        let select = |key: &str| -> Vec<String> {
            match &doc[key] {
                Value::Array(v) => v
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect(),
                Value::String(s) => s
                    .split(|c: char| c.is_whitespace() || c == ',')
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
                    .collect(),
                _ => vec![],
            }
        };
        let scopes = match self.scopes_claim.as_deref() {
            Some(key) => select(key),
            None => ["scope", "scp", "roles", "permissions"]
                .into_iter()
                .map(select)
                .find(|s| !s.is_empty())
                .unwrap_or_default(),
        };
        Principal {
            id,
            name,
            scopes,
            anonymous: false,
            tenant: None,
        }
    }
}

pub struct JwtOptions {
    pub issuer: String,
    pub claims: ClaimsOptions,
    pub jwks: Option<Value>,
    pub jwks_uri: Option<String>,
    pub algorithms: Vec<String>,
    pub clock_tolerance: Duration,
    pub cache: Duration,
    pub refresh_cooldown: Duration,
    pub timeout: Duration,
    pub max_bytes: usize,
}
impl Default for JwtOptions {
    fn default() -> Self {
        Self {
            issuer: String::new(),
            claims: ClaimsOptions::default(),
            jwks: None,
            jwks_uri: None,
            algorithms: JWT_ALGORITHMS.iter().map(|s| s.to_string()).collect(),
            clock_tolerance: Duration::ZERO,
            cache: Duration::from_secs(600),
            refresh_cooldown: Duration::from_secs(30),
            timeout: Duration::from_secs(5),
            max_bytes: 1 << 20,
        }
    }
}
pub struct IntrospectionOptions {
    pub endpoint: String,
    /// Stable namespace for this identity authority. Defaults to the exact endpoint string.
    pub namespace: Option<String>,
    pub client_id: String,
    pub client_secret: String,
    pub claims: ClaimsOptions,
    pub timeout: Duration,
    pub max_bytes: usize,
}
impl Default for IntrospectionOptions {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            namespace: None,
            client_id: String::new(),
            client_secret: String::new(),
            claims: ClaimsOptions::default(),
            timeout: Duration::from_secs(5),
            max_bytes: 1 << 20,
        }
    }
}
fn unavailable() -> GatewayError {
    GatewayError::internal("identity provider temporarily unavailable")
}

#[derive(Clone)]
struct Provider {
    url: Url,
    client: reqwest::Client,
    timeout: Duration,
    limit: usize,
}
impl Provider {
    fn new(url: &str, timeout: Duration, limit: usize) -> GatewayResult<Self> {
        let err = || GatewayError::internal("invalid provider endpoint or bounds");
        let url = Url::parse(url).map_err(|_| err())?;
        if timeout.is_zero()
            || limit == 0
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || !(url.scheme() == "https"
                || url.scheme() == "http"
                    && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")))
        {
            return Err(err());
        }
        let client = reqwest::Client::builder()
            .user_agent(crate::http_body::USER_AGENT)
            .timeout(timeout)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| err())?;
        Ok(Self {
            url,
            client,
            timeout,
            limit,
        })
    }
    async fn document(
        &self,
        credentials: Option<(&str, &str, &str)>,
    ) -> GatewayResult<Option<Value>> {
        let builder = match credentials {
            None => self.client.get(self.url.clone()),
            Some((id, secret, token)) => {
                let body = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("token", token)
                    .append_pair("token_type_hint", "access_token")
                    .finish();
                self.client
                    .post(self.url.clone())
                    .basic_auth(form_component(id), Some(form_component(secret)))
                    .header("content-type", "application/x-www-form-urlencoded")
                    .body(body)
            }
        };
        tokio::time::timeout(self.timeout, async {
            let mut res = builder
                .header("accept", "application/json")
                .header("accept-encoding", "identity")
                .send()
                .await
                .map_err(|_| unavailable())?;
            if res.status().is_client_error() && res.status().as_u16() != 429 {
                return Ok(None);
            }
            if !res.status().is_success()
                || res.content_length().is_some_and(|n| n > self.limit as u64)
            {
                return Err(unavailable());
            }
            let mut raw = vec![];
            while let Some(chunk) = res.chunk().await.map_err(|_| unavailable())? {
                if chunk.len() > self.limit - raw.len() {
                    return Err(unavailable());
                }
                raw.extend_from_slice(&chunk);
            }
            let value = serde_json::from_slice::<Value>(&raw).map_err(|_| unavailable())?;
            Ok(value.is_object().then_some(value))
        })
        .await
        .map_err(|_| unavailable())?
    }
}

// RFC 6749 §2.3.1 requires form-encoding each side of the colon separately.
fn form_component(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

pub struct IntrospectionAuthenticator {
    namespace: String,
    provider: Provider,
    opts: IntrospectionOptions,
}
impl IntrospectionAuthenticator {
    pub fn new(opts: IntrospectionOptions) -> GatewayResult<Self> {
        opts.claims.validate()?;
        if opts.client_id.is_empty() || opts.client_secret.is_empty() {
            return Err(GatewayError::internal("missing introspection credentials"));
        }
        let namespace = opts.namespace.as_deref().unwrap_or(&opts.endpoint);
        if namespace.trim().is_empty() {
            return Err(GatewayError::internal("empty introspection namespace"));
        }
        Ok(Self {
            namespace: BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(namespace.as_bytes())),
            provider: Provider::new(&opts.endpoint, opts.timeout, opts.max_bytes)?,
            opts,
        })
    }
    /// Convenience check. Use `try_verify` when handling retryable provider failures.
    pub async fn verify(&self, token: &str) -> Option<Principal> {
        self.try_verify(token).await.ok().flatten()
    }
    /// A failed transport or unavailable provider differs from an invalid token.
    pub async fn try_verify(&self, token: &str) -> GatewayResult<Option<Principal>> {
        if token.is_empty() {
            return Ok(None);
        }
        let Some(doc) = self
            .provider
            .document(Some((
                &self.opts.client_id,
                &self.opts.client_secret,
                token,
            )))
            .await?
        else {
            return Ok(None);
        };
        if doc["active"] != true || !self.opts.claims.accepts(&doc["aud"]) {
            return Ok(None);
        }
        // Never silently downgrade a malformed user claim to an application ID.
        let (kind, subject) = if let Some(sub) = doc.get("sub") {
            ("user", sub)
        } else if let Some(name) = doc.get("username") {
            ("username", name)
        } else {
            ("client", &doc["client_id"])
        };
        Ok(subject.as_str().filter(|s| !s.trim().is_empty()).map(|id| {
            self.opts
                .claims
                .principal(format!("introspect-{kind}:{}:{id}", self.namespace), &doc)
        }))
    }
    pub fn into_authenticator(self) -> Authenticator {
        let auth = Arc::new(self);
        Arc::new(move |token, _| {
            let auth = auth.clone();
            Box::pin(async move { auth.try_verify(&token).await })
        })
    }
}
fn read_keys(doc: &Value) -> Option<Arc<Vec<Value>>> {
    let keys = doc["keys"].as_array()?;
    keys.iter()
        .all(|k| k["kty"].is_string())
        .then(|| Arc::new(keys.clone()))
}

type KeySet = Arc<Vec<Value>>;
type Download = Shared<BoxFuture<'static, Option<KeySet>>>;

#[derive(Default)]
struct Cache {
    keys: Arc<Vec<Value>>,
    until: Option<Instant>,
    retry: Option<Instant>,
    refresh: Option<Instant>,
    pending: Option<Download>,
}
impl Cache {
    fn fresh(&self) -> bool {
        self.until.is_some_and(|t| t > Instant::now())
    }
    fn ready(&self, kid: Option<&str>) -> bool {
        self.fresh()
            && (kid.is_none_or(|s| self.keys.iter().any(|k| k["kid"] == s))
                || self.refresh.is_some_and(|t| t > Instant::now()))
    }
    fn usable(&self) -> Option<Arc<Vec<Value>>> {
        self.fresh().then(|| self.keys.clone())
    }
}

pub struct JwtAuthenticator {
    opts: JwtOptions,
    source: Option<Provider>,
    inline: Option<Arc<Vec<Value>>>,
    cache: Arc<Mutex<Cache>>,
}
impl JwtAuthenticator {
    pub fn new(mut opts: JwtOptions) -> GatewayResult<Self> {
        opts.claims.validate()?;
        if opts.issuer.is_empty() {
            return Err(GatewayError::internal("JWT issuer required"));
        }
        let (inline, source) = if let Some(doc) = opts.jwks.take() {
            (
                Some(read_keys(&doc).ok_or_else(|| GatewayError::internal("invalid JWKS"))?),
                None,
            )
        } else {
            (
                None,
                Some(Provider::new(
                    opts.jwks_uri.as_deref().unwrap_or_default(),
                    opts.timeout,
                    opts.max_bytes,
                )?),
            )
        };
        Ok(Self {
            opts,
            source,
            inline,
            cache: Default::default(),
        })
    }
    async fn lookup(&self, kid: Option<&str>) -> Option<KeySet> {
        if let Some(v) = &self.inline {
            return Some(v.clone());
        }
        let pending = {
            let mut cache = self.cache.lock().await;
            if cache.ready(kid) || cache.retry.is_some_and(|t| t > Instant::now()) {
                return cache.usable();
            }
            if let Some(pending) = &cache.pending {
                pending.clone()
            } else {
                // The download owns cache publication and backoff. Dropping every
                // waiting request cannot abandon either operation. Each waiter
                // gets the same snapshot, even with a zero-length cache lifetime.
                let early = cache.fresh();
                let (shared, source) = (self.cache.clone(), self.source.clone()?);
                let (cooldown, lifetime) = (self.opts.refresh_cooldown, self.opts.cache);
                let task = tokio::spawn(async move {
                    let downloaded = AssertUnwindSafe(source.document(None))
                        .catch_unwind()
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .flatten()
                        .and_then(|doc| read_keys(&doc));
                    let mut cache = shared.lock().await;
                    let now = Instant::now();
                    cache.pending = None;
                    if early {
                        cache.refresh = now.checked_add(cooldown);
                    }
                    if let Some(keys) = downloaded {
                        cache.keys = keys.clone();
                        cache.until = now.checked_add(lifetime);
                        cache.retry = None;
                        Some(keys)
                    } else {
                        cache.retry = now.checked_add(
                            cooldown.clamp(Duration::from_secs(1), Duration::from_secs(5)),
                        );
                        cache.usable()
                    }
                });
                let pending = async move { task.await.ok().flatten() }.boxed().shared();
                cache.pending = Some(pending.clone());
                pending
            }
        };
        pending.await
    }
    fn valid(&self, c: &Value) -> bool {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as f64;
        let skew = self.opts.clock_tolerance.as_secs_f64();
        c["iss"] == self.opts.issuer
            && !str_field(c, "sub").is_empty()
            && self.opts.claims.accepts(&c["aud"])
            && c["exp"].as_f64().is_some_and(|exp| exp + skew > now)
            && c.get("nbf")
                .is_none_or(|v| v.as_f64().is_some_and(|nbf| nbf - skew <= now))
    }
    /// Convenience check. Use `try_verify` to distinguish key-fetch failures.
    pub async fn verify(&self, token: &str) -> Option<Principal> {
        self.try_verify(token).await.ok().flatten()
    }
    pub async fn try_verify(&self, token: &str) -> GatewayResult<Option<Principal>> {
        let parsed = || {
            let (signed, encoded) = token.rsplit_once('.')?;
            let (h, payload) = signed.split_once('.')?;
            let decode = |s: &str| {
                serde_json::from_slice::<Value>(&BASE64_URL_SAFE_NO_PAD.decode(s).ok()?).ok()
            };
            let header = decode(h)?;
            let claims = decode(payload)?;
            let alg = header["alg"].as_str()?;
            let kid = header["kid"].as_str();
            if header.get("crit").is_some()
                || header.get("kid").is_some() && kid.is_none_or(str::is_empty)
                || !JWT_ALGORITHMS.contains(&alg)
                || !self.opts.algorithms.iter().any(|s| s == alg)
                || !self.valid(&claims)
            {
                return None;
            }
            let signature = BASE64_URL_SAFE_NO_PAD.decode(encoded).ok()?;
            Some((signed, header, claims, signature))
        };
        let Some((signed, header, claims, signature)) = parsed() else {
            return Ok(None);
        };
        let alg = str_field(&header, "alg");
        let kid = header["kid"].as_str();
        let keys = self.lookup(kid).await.ok_or_else(unavailable)?;
        for key in keys.iter() {
            if compatible_jwk(key, alg, kid)
                && verify_signature(key, alg, signed.as_bytes(), &signature).unwrap_or(false)
                && self.valid(&claims)
            {
                return Ok(Some(self.opts.claims.principal(
                    format!("jwt:{}#{}", self.opts.issuer, str_field(&claims, "sub")),
                    &claims,
                )));
            }
        }
        Ok(None)
    }
    pub fn into_authenticator(self) -> Authenticator {
        let auth = Arc::new(self);
        Arc::new(move |token, _| {
            let auth = auth.clone();
            Box::pin(async move { auth.try_verify(&token).await })
        })
    }
}
pub(crate) fn compatible_jwk(k: &Value, alg: &str, kid: Option<&str>) -> bool {
    if kid.is_some_and(|v| k["kid"] != v)
        || k.get("alg").is_some_and(|v| v != alg)
        || k.get("use").is_some_and(|v| v != "sig")
        || k.get("key_ops").is_some_and(|v| {
            v.as_array()
                .is_none_or(|a| !a.iter().any(|s| s == "verify"))
        })
    {
        return false;
    }
    match alg {
        "ES256" => k["kty"] == "EC" && k["crv"] == "P-256",
        "ES384" => k["kty"] == "EC" && k["crv"] == "P-384",
        "ES512" => k["kty"] == "EC" && k["crv"] == "P-521",
        "EdDSA" => k["kty"] == "OKP" && k["crv"] == "Ed25519",
        _ => k["kty"] == "RSA" && JWT_ALGORITHMS.contains(&alg),
    }
}
pub(crate) fn verify_signature(k: &Value, alg: &str, input: &[u8], sig: &[u8]) -> Option<bool> {
    if alg == "ES512" {
        use p521::ecdsa::{Signature, VerifyingKey, signature::Verifier};
        let mut point = vec![4];
        for col in ["x", "y"] {
            let component = BASE64_URL_SAFE_NO_PAD.decode(k[col].as_str()?).ok()?;
            if component.len() != 66 {
                return None;
            }
            point.extend_from_slice(&component);
        }
        let key = VerifyingKey::from_sec1_bytes(&point).ok()?;
        return Some(key.verify(input, &Signature::from_slice(sig).ok()?).is_ok());
    }
    let algorithm: Algorithm = alg.parse().ok()?;
    let key = match k["kty"].as_str()? {
        "EC" => DecodingKey::from_ec_components(k["x"].as_str()?, k["y"].as_str()?),
        "RSA" => DecodingKey::from_rsa_components(k["n"].as_str()?, k["e"].as_str()?),
        "OKP" => {
            let x = k["x"].as_str()?;
            if BASE64_URL_SAFE_NO_PAD.decode(x).ok()?.len() != 32 || sig.len() != 64 {
                return None;
            }
            DecodingKey::from_ed_components(x)
        }
        _ => return None,
    }
    .ok()?;
    // Do not set (or depend on) a process-wide provider in the host app.
    let verifier =
        (jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.verifier_factory)(&algorithm, &key)
            .ok()?;
    Some(verifier.verify(input, &sig.to_vec()).is_ok())
}
