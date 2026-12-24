//! One-time paid resources over HTTP and MCP. Credentials and state records are
//! sensitive. Configure a shared store and a host-owned key on every worker.
use super::{
    Money,
    budget::{now_ms, stamp},
    engine::field,
};
use crate::{
    doctor::decode_object,
    operations::stable_stringify as jcs,
    state::{SharedStore, StoreResult},
};
use async_trait::async_trait;
use base64::prelude::*;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use uuid::Uuid;
mod leases;
mod surface;
pub use surface::*;

pub const MPP_DRAFT: &str = "draft-httpauth-payment-01";
pub const MPP_MCP_BINDING: &str = "draft-payment-transport-mcp-00";
const HEADER: &str = "Payment-Authorization";
const FIELDS: [&str; 10] = [
    "realm",
    "id",
    "method",
    "intent",
    "request",
    "expires",
    "digest",
    "description",
    "opaque",
    "header",
];

/// A stable error code plus acceptance evidence when a delivery is pending or parked.
#[derive(Debug)]
pub struct MppError {
    pub code: &'static str,
    pub receipt: Option<Value>,
}
impl std::fmt::Display for MppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code)
    }
}
impl std::error::Error for MppError {}
type Failure = Box<dyn std::error::Error + Send + Sync>;
fn rejected(code: &'static str) -> Failure {
    Box::new(MppError {
        code,
        receipt: None,
    })
}
fn malformed() -> Failure {
    rejected("malformed")
}
fn invalid() -> Failure {
    rejected("invalid_challenge")
}
fn valid(s: &str) -> bool {
    !s.bytes().any(|b| b < 32 || b == 127)
}
fn b64(b: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(b)
}
fn digest(raw: &str) -> String {
    b64(Sha256::digest(raw))
}
fn same(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}
fn mac(s: &str, key: &str) -> [u8; 32] {
    let mut op =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC supports variable-length keys");
    op.update(s.as_bytes());
    op.finalize().into_bytes().into()
}

pub fn serialize_challenge(c: &Value) -> StoreResult<String> {
    let map = c.as_object().ok_or_else(malformed)?;
    if map.values().any(|v| v.as_str().is_none_or(|s| !valid(s)))
        || c.get("header").is_some_and(|v| v != HEADER)
    {
        return Err(malformed());
    }
    let mut fields = vec![];
    for (i, key) in FIELDS.iter().enumerate() {
        let s = field(c, key);
        if s.is_empty() {
            if i < 5 {
                return Err(malformed());
            }
            continue;
        }
        fields.push(format!("{}={}", key, json!(s)));
    }
    Ok(format!("Payment {}", fields.join(", ")))
}
fn scheme(s: &str) -> Option<&str> {
    let (prefix, raw) = s.split_once(char::is_whitespace)?;
    prefix
        .eq_ignore_ascii_case("Payment")
        .then(|| raw.trim_start())
}
pub fn parse_challenge(s: &str) -> StoreResult<Value> {
    if s.len() > 65536 || s.bytes().any(|b| b < 32 && b != 9 || b == 127) {
        return Err(malformed());
    }
    let mut text = scheme(s.trim()).ok_or_else(malformed)?;
    let mut fields = json!({});
    loop {
        let (name, value) = text.split_once('=').ok_or_else(malformed)?;
        let name = name.trim_end().to_ascii_lowercase();
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || fields.get(&name).is_some()
        {
            return Err(malformed());
        }
        let mut chars = value
            .trim_start()
            .strip_prefix('"')
            .ok_or_else(malformed)?
            .chars();
        let mut v = String::new();
        loop {
            match chars.next().ok_or_else(malformed)? {
                '"' => break,
                '\\' => v.push(chars.next().ok_or_else(malformed)?),
                c => v.push(c),
            }
        }
        fields[name] = json!(v);
        text = chars.as_str().trim_start();
        if text.is_empty() {
            break;
        }
        text = text.strip_prefix(',').ok_or_else(malformed)?.trim_start();
    }
    serialize_challenge(&fields)?;
    if let Some(map) = fields.as_object_mut() {
        map.retain(|k, v| FIELDS.contains(&k.as_str()) && v != "")
    }
    Ok(fields)
}
pub fn encode_credential(v: &Value) -> String {
    b64(jcs(v))
}
pub fn encode_receipt(v: &Value) -> String {
    b64(jcs(v))
}
pub fn decode_credential(value: &str) -> StoreResult<Value> {
    if value.len() > 1048576 {
        return Err(malformed());
    }
    let raw = scheme(value).unwrap_or(value).trim();
    let buf = BASE64_URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| malformed())?;
    let mut data = decode_object(&buf).ok_or_else(malformed)?;
    if data["challenge"].is_object() {
        data["challenge"] = json!(serialize_challenge(&data["challenge"])?)
    }
    if !data["challenge"].is_string() || !data["payload"].is_object() {
        return Err(malformed());
    }
    Ok(data)
}

/// The processor returns a reference when it accepts a proof. Keep errors private.
#[async_trait]
pub trait MppMethod: Send + Sync {
    fn capabilities(&self) -> Value;
    async fn verify(&self, challenge: &Value, payload: &Value) -> StoreResult<String>;
}
pub struct SandboxMppMethod {
    secret: String,
}
impl SandboxMppMethod {
    pub fn new(secret: Option<&str>) -> StoreResult<Self> {
        let secret = secret.filter(|s| !s.is_empty());
        if secret.is_none() && std::env::var("NODE_ENV").as_deref() == Ok("production") {
            return Err("SandboxMppMethod needs an explicit secret in production".into());
        }
        Ok(Self {
            secret: secret.unwrap_or("mpp-sandbox-secret").into(),
        })
    }
    pub fn issue(&self, id: &str) -> Value {
        json!({"proof":b64(mac(id,&self.secret))})
    }
}
#[async_trait]
impl MppMethod for SandboxMppMethod {
    fn capabilities(&self) -> Value {
        json!({"name":"sandbox","versions":["1"],"simulated":true})
    }
    async fn verify(&self, c: &Value, payload: &Value) -> StoreResult<String> {
        let id = field(c, "id");
        if !same(field(payload, "proof"), field(&self.issue(id), "proof")) {
            return Err(rejected("verification_failed"));
        }
        Ok(format!("mpp_sbx_{}", id.get(..16).ok_or_else(malformed)?))
    }
}

pub struct Mpp {
    store: SharedStore,
    key: String,
    methods: Vec<Arc<dyn MppMethod>>,
    realm: String,
    default_method: String,
    pub intent: String,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    ttl: Duration,
    lease: Duration,
}

impl Mpp {
    pub fn new(
        store: SharedStore,
        realm: &str,
        challenge_key: &str,
        methods: Vec<Arc<dyn MppMethod>>,
        default_method: &str,
    ) -> StoreResult<Self> {
        if realm.is_empty() || !valid(realm) || challenge_key.is_empty() {
            return Err("MPP requires a realm and key".into());
        }
        let v = Self {
            store,
            key: challenge_key.into(),
            methods,
            realm: realm.into(),
            default_method: default_method.into(),
            intent: "charge".into(),
            now: Arc::new(now_ms),
            ttl: Duration::from_secs(300),
            lease: Duration::from_secs(30),
        };
        v.method(default_method)?;
        Ok(v)
    }
    pub fn set_durations(&mut self, lifetime: Duration, lease: Duration) -> StoreResult<()> {
        if lifetime.as_millis() == 0
            || lease.as_millis() == 0
            || lifetime.as_millis() > i64::MAX as u128
            || lease.as_millis() > i64::MAX as u128
        {
            return Err("invalid MPP lifetime or lease".into());
        }
        self.ttl = lifetime;
        self.lease = lease;
        Ok(())
    }
    pub fn lease(&self) -> Duration {
        self.lease
    }
    fn retention(&self) -> Option<Duration> {
        Some(self.ttl + Duration::from_secs(60))
    }
    pub fn method(&self, name: &str) -> StoreResult<&Arc<dyn MppMethod>> {
        self.methods
            .iter()
            .find(|v| v.capabilities()["name"] == name)
            .ok_or_else(|| rejected("unsupported_method"))
    }
    fn id(&self, c: &Value) -> StoreResult<String> {
        let mut parts = vec!["mpp1"];
        for key in [
            "realm", "method", "intent", "request", "expires", "digest", "opaque", "header",
        ] {
            let s = field(c, key);
            if key == "header" && s.is_empty() {
                continue;
            }
            if s.contains('|') || !valid(s) {
                return Err(malformed());
            }
            parts.push(s);
        }
        Ok(mac(&parts.join("|"), &self.key)[..16]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect())
    }
    pub fn issue(&self, request: &Value, options: &Value) -> StoreResult<Value> {
        let name = options["method"].as_str().unwrap_or(&self.default_method);
        self.method(name)?;
        let text = jcs(request);
        let expiry = (self.now)()
            .checked_add(self.ttl.as_millis() as i64)
            .ok_or_else(malformed)?;
        let mut c = json!({"realm":self.realm,"method":name,"intent":self.intent,
     "request":b64(&text),"digest":format!("sha-256={}",digest(&text)),"expires":stamp(expiry)?});
        for k in ["description", "header", "opaque"] {
            if !field(options, k).is_empty() {
                c[k] = options[k].clone()
            }
        }
        if options["opaque"].is_null() {
            c["opaque"] = json!(b64(json!({"nonce":Uuid::new_v4().to_string()}).to_string()))
        }
        c["id"] = json!(self.id(&c)?);
        serialize_challenge(&c)?;
        Ok(c)
    }
    pub async fn verify(
        &self,
        value: &str,
        request: &Value,
        method: Option<&str>,
    ) -> StoreResult<Value> {
        self.verify_at(value, request, method, None).await
    }
    async fn verify_at(
        &self,
        value: &str,
        request: &Value,
        method: Option<&str>,
        transport: Option<&str>,
    ) -> StoreResult<Value> {
        let cred = decode_credential(value)?;
        let c = parse_challenge(field(&cred, "challenge")).map_err(|_| invalid())?;
        if transport.is_some_and(|field| field != c["header"].as_str().unwrap_or("Authorization")) {
            return Err(invalid());
        }
        if method.is_some_and(|m| m != c["method"]) {
            return Err(rejected("method_mismatch"));
        }
        let id = field(&c, "id");
        if !same(id, &self.id(&c)?) || c["realm"] != self.realm || c["intent"] != self.intent {
            return Err(invalid());
        }
        if c["request"] != b64(jcs(request)) {
            return Err(rejected("request_mismatch"));
        }
        let expiry =
            chrono::DateTime::parse_from_rfc3339(field(&c, "expires")).map_err(|_| invalid())?;
        if expiry.timestamp_millis() < (self.now)() {
            return Err(rejected("expired"));
        }
        let processor = self.method(field(&c, "method"))?;
        let proof = digest(&jcs(&cred["payload"]));
        let used = format!("mpp:used:{id}");
        if !self
            .store
            .add(&used, json!(proof), self.retention())
            .await?
        {
            if self
                .store
                .get(&used)
                .await?
                .as_ref()
                .and_then(Value::as_str)
                .is_some_and(|s| !same(s, &proof))
            {
                return Err(rejected("verification_failed"));
            }
            return self.recover(&c, &proof).await;
        }
        if self.outcome(id).await?.is_some()
            || self
                .store
                .get(&format!("mpp:accepted:{id}"))
                .await?
                .is_some()
        {
            return self.recover(&c, &proof).await;
        }
        self.store
            .set(&format!("mpp:payload:{id}"), json!(proof), self.retention())
            .await?;
        let Ok(reference) = processor.verify(&c, &cred["payload"]).await else {
            self.store.delete(&used).await?;
            return Err(rejected("verification_failed"));
        };
        let r = json!({"status":"success","method":c["method"],"timestamp":stamp((self.now)())?,"reference":reference});
        self.store
            .set(&format!("mpp:accepted:{id}"), r.clone(), self.retention())
            .await?;
        if let Some(v) = self.begin(&c, &r).await? {
            return Ok(v);
        }
        self.recover(&c, &proof).await
    }
}
