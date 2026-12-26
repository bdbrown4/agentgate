//! Optional operation counters. No request or response bodies are stored.
use super::*;
use std::{
    panic::catch_unwind,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

const HOUR: u64 = 3_600_000;

/// Per-instance totals. Sink deltas always carry count 1.
#[derive(Clone, Debug, serde::Serialize)]
pub struct McpCount {
    /// UTC hour start, in milliseconds since the Unix epoch.
    pub hour: u64,
    pub method: &'static str,
    pub protocol: &'static str,
    pub source: &'static str,
    pub outcome: &'static str,
    pub count: u64,
}

type Classifier = dyn Fn(&HttpRequest) -> &'static str + Send + Sync;
/// Use monitor, test or referral as hints. Any other label maps to unattributed.
#[derive(Clone, Default)]
pub struct McpAnalyticsOptions {
    pub hours: Option<u8>,
    pub classify: Option<Arc<Classifier>>,
    pub on_count: Option<Arc<dyn Fn(McpCount) + Send + Sync>>,
}

#[derive(Default)]
struct Buckets {
    current: u64,
    rows: HashMap<(u64, &'static str, &'static str, &'static str, &'static str), McpCount>,
}

struct Counter {
    hours: u64,
    options: McpAnalyticsOptions,
    totals: Mutex<Buckets>,
}

/// Clones share one set of in-process totals.
#[derive(Clone)]
pub struct McpAnalytics(Arc<Counter>);

impl McpAnalytics {
    pub fn new(options: McpAnalyticsOptions) -> GatewayResult<Self> {
        let hours = options.hours.unwrap_or(24);
        if !(1..=24).contains(&hours) {
            return Err(GatewayError::internal("hours must be 1 through 24"));
        }
        Ok(Self(Arc::new(Counter {
            hours: u64::from(hours),
            options,
            totals: Mutex::default(),
        })))
    }

    fn buckets(&self) -> std::sync::MutexGuard<'_, Buckets> {
        let mut buckets = self.0.totals.lock().unwrap_or_else(|e| e.into_inner());
        let hour = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            / 3600
            * HOUR;
        if hour != buckets.current {
            buckets
                .rows
                .retain(|_, row| row.hour <= hour && hour - row.hour < self.0.hours * HOUR);
            buckets.current = hour;
        }
        buckets
    }

    /// Detached totals in no particular order.
    pub fn snapshot(&self) -> Vec<McpCount> {
        self.buckets().rows.values().cloned().collect()
    }

    pub(super) fn begin<'a>(
        &'a self,
        request: &'a HttpRequest,
        body: &Value,
        modern: bool,
    ) -> Option<Observation<'a>> {
        let valid_id = body["id"].is_string()
            || body["id"]
                .as_f64()
                .is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0);
        if body["jsonrpc"] != "2.0" || !valid_id {
            return None;
        }
        let method = match str_field(body, "method") {
            "initialize" => "initialize",
            "server/discover" => "server/discover",
            "tools/list" => "tools/list",
            "tools/call" => "tools/call",
            _ => return None,
        };
        Some(Observation {
            analytics: self,
            request,
            method,
            protocol: if modern { "modern" } else { "legacy" },
            outcome: "cancelled",
        })
    }
}

// A dropped SSE future has no terminal reply, even if its tool had already started.
pub(super) struct Observation<'a> {
    analytics: &'a McpAnalytics,
    request: &'a HttpRequest,
    method: &'static str,
    protocol: &'static str,
    outcome: &'static str,
}
impl Observation<'_> {
    pub(super) fn finish(&mut self, reply: &Value, pending: bool) {
        let result = &reply["result"];
        self.outcome = if !result.is_object() || reply.get("error").is_some() {
            "error"
        } else if pending || result["resultType"] == "input_required" {
            "pending"
        } else if result["isError"] == true || !result["error"].is_null() {
            "error"
        } else {
            "success"
        };
    }
}
impl Drop for Observation<'_> {
    fn drop(&mut self) {
        let options = &self.analytics.0.options;
        let source = options
            .classify
            .as_ref()
            .and_then(|f| catch_unwind(AssertUnwindSafe(|| f(self.request))).ok())
            .filter(|s| matches!(*s, "test" | "monitor" | "referral"))
            .unwrap_or("unattributed");
        let delta = {
            let mut totals = self.analytics.buckets();
            let hour = totals.current;
            let outcome = if std::thread::panicking() {
                "error"
            } else {
                self.outcome
            };
            let delta = McpCount {
                hour,
                method: self.method,
                protocol: self.protocol,
                source,
                outcome,
                count: 1,
            };
            totals
                .rows
                .entry((hour, self.method, self.protocol, source, outcome))
                .and_modify(|row| row.count += 1)
                .or_insert_with(|| delta.clone());
            delta
        };
        if let Some(sink) = &options.on_count {
            let _ = catch_unwind(AssertUnwindSafe(|| sink(delta)));
        }
    }
}

impl AgentGateway {
    /// Enable operation counters before handing the gateway to the router.
    pub fn set_mcp_analytics(&mut self, analytics: McpAnalytics) {
        self.mcp_analytics = Some(analytics);
    }
}
