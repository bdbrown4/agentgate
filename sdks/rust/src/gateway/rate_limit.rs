//! Per-identity quotas with local windows and optional cross-worker counters.
use super::*;
use crate::state::SharedStore;
use std::{
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Debug, Clone)]
pub struct RateDecision {
    pub ok: bool,
    pub limit: i64,
    pub remaining: i64,
    pub reset_at: i64,
}
impl RateDecision {
    fn response(self) -> (bool, HeaderMap) {
        let mut h = HeaderMap::new();
        set(&mut h, "x-ratelimit-limit", &self.limit.to_string());
        set(&mut h, "x-ratelimit-remaining", &self.remaining.to_string());
        set(
            &mut h,
            "x-ratelimit-reset",
            &((self.reset_at + 999) / 1000).to_string(),
        );
        if !self.ok {
            let retry = (self.reset_at - now()).max(0);
            set(
                &mut h,
                "retry-after",
                &((retry + 999) / 1000).max(1).to_string(),
            );
            // Internal dispatch metadata. Never forwarded as a response header.
            set(&mut h, "agentgate-retry-ms", &retry.to_string());
        }
        (self.ok, h)
    }
}
#[derive(Default)]
struct Local {
    sequence: u64,
    buckets: HashMap<String, (i64, i64, u64)>,
    verifying: HashMap<String, i64>,
}
pub struct RateLimiter {
    max: i64,
    window_ms: i64,
    local: Mutex<Local>,
    store: Option<SharedStore>,
    trust_proxy: bool,
}
impl Default for RateLimiter {
    fn default() -> Self {
        Self {
            max: 120,
            window_ms: 60_000,
            local: Mutex::default(),
            store: None,
            trust_proxy: false,
        }
    }
}
struct Permit<'a>(&'a RateLimiter, &'a str);
impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut map = self.0.local.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = map.verifying.get_mut(self.1) {
            *n -= 1;
            if *n <= 0 {
                map.verifying.remove(self.1);
            }
        }
    }
}
impl RateLimiter {
    pub fn new(max: i64, window: Duration) -> GatewayResult<Self> {
        if max < 1 || window.as_millis() < 1 || window.as_millis() > i64::MAX as u128 / 2 {
            return Err(GatewayError::internal("invalid rate limit"));
        }
        Ok(Self {
            max,
            window_ms: window.as_millis() as i64,
            ..Self::default()
        })
    }
    pub fn with_store(mut self, store: SharedStore) -> Self {
        self.store = Some(store);
        self
    }
    /// Only enable when the nearest proxy appends the client address.
    pub fn trust_proxy(mut self, enabled: bool) -> Self {
        self.trust_proxy = enabled;
        self
    }
    fn result(&self, n: i64, reset_at: i64) -> RateDecision {
        RateDecision {
            ok: n <= self.max,
            limit: self.max,
            remaining: (self.max - n).max(0),
            reset_at,
        }
    }
    pub fn check_local(&self, key: &str) -> RateDecision {
        let mut local = self.local.lock().unwrap_or_else(|e| e.into_inner());
        let t = now();
        let mut bucket = local
            .buckets
            .get(key)
            .copied()
            .filter(|(_, end, _)| *end > t)
            .unwrap_or_else(|| {
                local.sequence += 1;
                (0, t + self.window_ms, local.sequence)
            });
        bucket.0 += 1;
        local.buckets.insert(key.to_owned(), bucket);
        if local.buckets.len() > 10_000 {
            local.buckets.retain(|_, (_, end, _)| *end > t);
            if local.buckets.len() > 10_000
                && let Some(old) = local
                    .buckets
                    .iter()
                    .filter(|(k, _)| *k != key)
                    .min_by_key(|(_, v)| v.2)
                    .map(|(k, _)| k.clone())
            {
                local.buckets.remove(&old);
            }
        }
        self.result(bucket.0, bucket.1)
    }
    pub async fn check_shared(&self, key: &str) -> RateDecision {
        if let Some(s) = &self.store {
            let t = now();
            let start = t - t % self.window_ms;
            let reset = start + self.window_ms;
            let ttl = Duration::from_secs(((reset - t + 999) / 1000 + 1) as u64);
            if let Ok(n) = s.incr(&format!("rate:{key}:{start}"), Some(ttl)).await {
                return self.result(n, reset);
            }
        }
        self.check_local(key)
    }
    fn address(&self, r: &HttpRequest) -> String {
        if self.trust_proxy {
            let ip = r
                .headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|s| s.split(','))
                .map(str::trim)
                .rfind(|s| !s.is_empty())
                .unwrap_or_else(|| header(&r.headers, "x-real-ip").trim());
            if !ip.is_empty() {
                return format!("ip:{ip}");
            }
        }
        r.remote_addr
            .map_or_else(|| "unattributed".into(), |a| format!("ip:{}", a.ip()))
    }
    fn acquire<'a>(&'a self, address: &'a str) -> Option<Permit<'a>> {
        let mut local = self.local.lock().unwrap_or_else(|e| e.into_inner());
        let max = if address == "unattributed" {
            64
        } else {
            64.min(self.max)
        };
        let n = local.verifying.entry(address.to_owned()).or_default();
        if *n >= max {
            return None;
        }
        *n += 1;
        Some(Permit(self, address))
    }
}
#[async_trait]
impl Quota for RateLimiter {
    fn governance_settings(&self) -> Option<(i64, i64, bool, bool)> {
        Some((
            self.max,
            self.window_ms,
            self.trust_proxy,
            self.store.is_some(),
        ))
    }
    async fn check(
        &self,
        r: &HttpRequest,
        caller: Option<&Principal>,
        protected: bool,
    ) -> (bool, HeaderMap) {
        let address = self.address(r);
        let key = if protected && !credential(&r.headers).is_empty() {
            caller
                .filter(|p| !p.anonymous && !p.id.is_empty())
                .map_or_else(
                    || format!("failed:{address}"),
                    |p| format!("principal:{}", digest(&p.id)),
                )
        } else {
            address
        };
        self.check_shared(&key).await.response()
    }
    async fn admit(
        &self,
        g: &AgentGateway,
        r: Arc<HttpRequest>,
        protected: bool,
    ) -> (Option<Principal>, bool, HeaderMap) {
        let token = credential(&r.headers);
        let address = self.address(&r);
        let hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let known = !token.is_empty() && g.keys.iter().any(|(key, _)| bool::from(hash.ct_eq(key)));
        if !protected || known || token.is_empty() {
            let key = if known {
                format!("key:{}", &digest(token)[..16])
            } else {
                address
            };
            let (ok, h) = self.check_shared(&key).await.response();
            return (
                if ok && protected {
                    g.identify(r).await
                } else {
                    None
                },
                ok,
                h,
            );
        }
        let Some(_guard) = self.acquire(&address) else {
            let (ok, h) = RateDecision {
                ok: false,
                limit: self.max,
                remaining: 0,
                reset_at: now() + 1000,
            }
            .response();
            return (None, ok, h);
        };
        let p = g.identify(r.clone()).await;
        let (ok, h) = self.check(&r, p.as_ref(), true).await;
        (p, ok, h)
    }
}
