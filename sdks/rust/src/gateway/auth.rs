//! Bearer authenticators with bounded provider reads and explicit issuer and audience checks.
use super::*;
use base64::prelude::*;
use jsonwebtoken::{Algorithm, DecodingKey};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock};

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
            client_id: String::new(),
            client_secret: String::new(),
            claims: ClaimsOptions::default(),
            timeout: Duration::from_secs(5),
            max_bytes: 1 << 20,
        }
    }
}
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
    async fn document(&self, credentials: Option<(&str, &str, &str)>) -> Option<Value> {
        let builder = match credentials {
            None => self.client.get(self.url.clone()),
            Some((id, secret, token)) => {
                let body = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("token", token)
                    .append_pair("token_type_hint", "access_token")
                    .finish();
                self.client
                    .post(self.url.clone())
                    .basic_auth(id, Some(secret))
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
                .ok()?;
            if !res.status().is_success()
                || res.content_length().is_some_and(|n| n > self.limit as u64)
            {
                return None;
            }
            let mut raw = vec![];
            while let Some(chunk) = res.chunk().await.ok()? {
                if chunk.len() > self.limit - raw.len() {
                    return None;
                }
                raw.extend_from_slice(&chunk);
            }
            serde_json::from_slice::<Value>(&raw)
                .ok()
                .filter(Value::is_object)
        })
        .await
        .ok()
        .flatten()
    }
}

pub struct IntrospectionAuthenticator {
    provider: Provider,
    opts: IntrospectionOptions,
}
impl IntrospectionAuthenticator {
    pub fn new(opts: IntrospectionOptions) -> GatewayResult<Self> {
        opts.claims.validate()?;
        if opts.client_id.is_empty() || opts.client_secret.is_empty() {
            return Err(GatewayError::internal("missing introspection credentials"));
        }
        Ok(Self {
            provider: Provider::new(&opts.endpoint, opts.timeout, opts.max_bytes)?,
            opts,
        })
    }
    pub async fn verify(&self, token: &str) -> Option<Principal> {
        if token.is_empty() {
            return None;
        }
        let doc = self
            .provider
            .document(Some((
                &self.opts.client_id,
                &self.opts.client_secret,
                token,
            )))
            .await?;
        if doc["active"] != true || !self.opts.claims.accepts(&doc["aud"]) {
            return None;
        }
        let (prefix, subject) = if let Some(sub) = doc["sub"].as_str() {
            ("introspect-user:", sub)
        } else {
            ("introspect-client:", doc["client_id"].as_str()?)
        };
        if subject.is_empty() {
            return None;
        }
        Some(
            self.opts
                .claims
                .principal(format!("{prefix}{subject}"), &doc),
        )
    }
    pub fn into_authenticator(self) -> Authenticator {
        let auth = Arc::new(self);
        Arc::new(move |token, _| {
            let auth = auth.clone();
            Box::pin(async move { Ok(auth.verify(&token).await) })
        })
    }
}
fn read_keys(doc: &Value) -> Option<Arc<Vec<Value>>> {
    let keys = doc["keys"].as_array()?;
    keys.iter()
        .all(|k| k["kty"].is_string())
        .then(|| Arc::new(keys.clone()))
}

#[derive(Default)]
struct Cache {
    keys: Arc<Vec<Value>>,
    until: Option<Instant>,
    retry: Option<Instant>,
    refresh: Option<Instant>,
    version: u64,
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
    cache: RwLock<Cache>,
    loading: Mutex<()>,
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
            cache: RwLock::default(),
            loading: Mutex::default(),
        })
    }
    async fn lookup(&self, kid: Option<&str>) -> Option<Arc<Vec<Value>>> {
        if let Some(v) = &self.inline {
            return Some(v.clone());
        }
        let version = {
            let cache = self.cache.read().await;
            if cache.ready(kid) {
                return Some(cache.keys.clone());
            }
            cache.version
        };
        // Callers that need a refresh share a single request. Known, fresh keys
        // remain usable while a possible rotation is being fetched.
        let _loading = self.loading.lock().await;
        let early = {
            let cache = self.cache.read().await;
            if cache.version != version
                || cache.ready(kid)
                || cache.retry.is_some_and(|t| t > Instant::now())
            {
                return cache.usable();
            }
            cache.fresh()
        };
        let result = self
            .source
            .as_ref()?
            .document(None)
            .await
            .and_then(|doc| read_keys(&doc));
        let mut cache = self.cache.write().await;
        let now = Instant::now();
        cache.version = cache.version.wrapping_add(1);
        if early {
            cache.refresh = now.checked_add(self.opts.refresh_cooldown)
        }
        if let Some(keys) = result {
            cache.keys = keys.clone();
            cache.until = now.checked_add(self.opts.cache);
            cache.retry = None;
            Some(keys)
        } else {
            cache.retry = now.checked_add(
                self.opts
                    .refresh_cooldown
                    .clamp(Duration::from_secs(1), Duration::from_secs(5)),
            );
            cache.usable()
        }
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
    pub async fn verify(&self, token: &str) -> Option<Principal> {
        let (signed, encoded) = token.rsplit_once('.')?;
        let (h, payload) = signed.split_once('.')?;
        let decode =
            |s: &str| serde_json::from_slice::<Value>(&BASE64_URL_SAFE_NO_PAD.decode(s).ok()?).ok();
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
        let keys = self.lookup(kid).await?;
        for key in keys.iter() {
            if compatible_jwk(key, alg, kid)
                && verify_signature(key, alg, signed.as_bytes(), &signature).unwrap_or(false)
                && self.valid(&claims)
            {
                return Some(self.opts.claims.principal(
                    format!("jwt:{}#{}", self.opts.issuer, claims["sub"].as_str()?),
                    &claims,
                ));
            }
        }
        None
    }
    pub fn into_authenticator(self) -> Authenticator {
        let auth = Arc::new(self);
        Arc::new(move |token, _| {
            let auth = auth.clone();
            Box::pin(async move { Ok(auth.verify(&token).await) })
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
        "OKP" => DecodingKey::from_ed_components(k["x"].as_str()?),
        _ => return None,
    }
    .ok()?;
    // Do not set (or depend on) a process-wide provider in the host app.
    let verifier =
        (jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.verifier_factory)(&algorithm, &key)
            .ok()?;
    Some(verifier.verify(input, &sig.to_vec()).is_ok())
}
