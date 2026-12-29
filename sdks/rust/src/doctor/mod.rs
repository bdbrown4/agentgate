//! Native website and local MCP checks. Website checks never invoke tools.
//! Only pass trusted executables to [Doctor::check_stdio]. Starting a process
//! runs its code even when Doctor does not call any tools.

pub(crate) mod baseline;
pub use baseline::{BaselineError, BaselineOptions};
mod assessments;
mod cases;
mod compact;
mod display;
mod guidance;
mod markup;
mod protocol;
mod search;
pub use search::{assess_search_quality, format_search_quality, read_search_quality};
mod site;
mod transport;
pub(crate) mod ucp;

pub(crate) fn decode_object(data: &[u8]) -> Option<serde_json::Value> {
    cases::decode(data)
        .ok()
        .filter(serde_json::Value::is_object)
}

use crate::VERSION;
use cases::plan;
use protocol::inspect;
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use transport::{Http, Local, resolve};

const MODERN: &str = "2026-07-28";
const LEGACY: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-][A-Za-z0-9_.:/-]{0,127}$").unwrap());
static ENV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap());

/// Invalid options are returned separately from failed inspections.
#[derive(Debug)]
pub struct OptionsError;
impl std::fmt::Display for OptionsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Invalid Doctor options, target, environment or case plan")
    }
}
impl std::error::Error for OptionsError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    Protocol,
    Transport,
    Timeout,
    Legacy,
}
type Probe<T> = Result<T, Fault>;
fn require(condition: bool) -> Probe<()> {
    if condition {
        Ok(())
    } else {
        Err(Fault::Protocol)
    }
}
fn contains(v: &Value, text: &str) -> bool {
    v.as_array()
        .is_some_and(|list| list.iter().any(|x| x == text))
}
fn nonblank(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}
fn status(ok: bool) -> &'static str {
    if ok { "pass" } else { "fail" }
}
fn advisory(ok: bool) -> &'static str {
    if ok { "pass" } else { "warn" }
}

/// Per-request deadline and expected tool names. Overall limit is the greater
/// of 30 seconds or twice the per-request limit.
pub struct Doctor {
    pub timeout_ms: u64,
    pub expect_tools: Vec<String>,
}
impl Default for Doctor {
    fn default() -> Self {
        Self {
            timeout_ms: 5000,
            expect_tools: vec![],
        }
    }
}

/// Site-only settings. Authorization and X-API-Key are the only accepted
/// credential headers. Anonymous checks never receive these headers.
#[derive(Default)]
pub struct SiteOptions {
    pub allow_cross_origin: bool,
    pub max_response_bytes: Option<usize>,
    pub max_duration_ms: Option<u64>,
    pub max_redirects: Option<usize>,
    pub front_door: bool,
    pub storefront: bool,
    pub domain_root: bool,
    pub disable: Vec<String>,
    pub registry: Option<String>,
    pub origin: Option<String>,
    pub headers: BTreeMap<String, String>,
}

/// Local checks are inspection-only by default. Setting cases requires the
/// exact set of tool names in allow_tools.
#[derive(Default)]
pub struct StdioOptions {
    pub legacy: bool,
    pub env: Vec<String>,
    pub cases: Option<PathBuf>,
    pub allow_tools: Vec<String>,
}

#[derive(Serialize)]
pub struct Finding {
    pub id: String,
    pub title: String,
    pub status: &'static str,
    pub observed: String,
    #[serde(rename = "discoverySource", skip_serializing_if = "Option::is_none")]
    pub discovery_source: Option<String>,
    pub expected: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<&'static str>,
}
#[derive(Default, Serialize)]
pub struct Inventory {
    pub count: usize,
    pub listed: Vec<String>,
}

/// Versioned, redacted output for CLI and library use.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub schema_version: u8,
    pub tool: &'static str,
    pub engine: &'static str,
    pub agentgate: &'static str,
    pub transport: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub ok: bool,
    pub incomplete: bool,
    pub duration_ms: u128,
    pub checks: Vec<Finding>,
    pub summary: BTreeMap<&'static str, usize>,
    pub tools: Inventory,
    pub tool_calls: usize,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub handshake: Value,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub assessments: Value,
}

impl Report {
    fn new(transport: &'static str) -> Self {
        Self {
            schema_version: 1,
            tool: "agentgate-doctor",
            engine: "rust",
            agentgate: VERSION,
            transport,
            url: None,
            origin: None,
            ok: true,
            incomplete: false,
            duration_ms: 0,
            checks: vec![],
            summary: BTreeMap::from([("pass", 0), ("warn", 0), ("fail", 0), ("skip", 0)]),
            tools: Inventory::default(),
            tool_calls: 0,
            handshake: Value::Null,
            assessments: Value::Null,
        }
    }
    fn add(&mut self, id: &str, state: &'static str, observed: &str) {
        self.ok &= state != "fail";
        *self.summary.entry(state).or_default() += 1;
        let (title, expected, remediation) = std::iter::successors(Some(id), |key| {
            key.rsplit_once('.').map(|(prefix, _)| prefix)
        })
        .find_map(guidance::lookup)
        .or_else(|| guidance::lookup("fallback"))
        .expect("static Doctor guidance");
        self.checks.push(Finding {
            id: id.into(),
            title: title.into(),
            expected,
            remediation: matches!(state, "warn" | "fail").then_some(remediation),
            status: state,
            discovery_source: (id.starts_with("discovery.")
                && matches!(
                    observed,
                    "body-link"
                        | "head-metadata"
                        | "http-header"
                        | "conventional-fallback"
                        | "ai-catalog"
                ))
            .then(|| observed.to_owned()),
            observed: if observed.is_empty() {
                state.into()
            } else {
                observed.into()
            },
        });
    }
    fn failure(&mut self, stage: &str, error: Fault) {
        let detail = if matches!(error, Fault::Timeout | Fault::Transport) {
            self.incomplete = true;
            "Transport unavailable or request deadline reached"
        } else {
            "Invalid or rejected protocol exchange"
        };
        self.add(stage, "fail", detail);
    }
    /// 0 for success, 1 for a failed check, 2 for incomplete inspection.
    pub fn exit_code(&self) -> u8 {
        if self.incomplete {
            2
        } else if self.ok {
            0
        } else {
            1
        }
    }
}

impl Doctor {
    fn validate(&self) -> Result<Duration, OptionsError> {
        if !(1..=120000).contains(&self.timeout_ms)
            || self.expect_tools.iter().any(|n| !NAME.is_match(n))
        {
            return Err(OptionsError);
        }
        Ok(Duration::from_millis(self.timeout_ms))
    }
    /// Inspect one operator-selected site. Off-origin public HTTPS reads require opt-in.
    pub async fn check(&self, url: &str, mut opts: SiteOptions) -> Result<Report, OptionsError> {
        let per = self.validate()?;
        let base = resolve(None, url).ok_or(OptionsError)?;
        if !opts.headers.is_empty()
            && base.scheme() != "https"
            && !matches!(base.host_str(), Some("127.0.0.1" | "[::1]"))
        {
            return Err(OptionsError);
        }
        if let Some(origin) = &opts.origin {
            let parsed = resolve(None, origin).ok_or(OptionsError)?;
            if parsed.path() != "/" {
                return Err(OptionsError);
            }
            opts.origin = Some(parsed.origin().ascii_serialization());
        }
        if opts.disable.iter().any(|s| {
            !matches!(
                s.as_str(),
                "a2a" | "mcp" | "guides" | "llmsTxt" | "aiCatalog" | "ucp"
            ) || s == "mcp" && (!self.expect_tools.is_empty() || opts.registry.is_some())
        }) || opts
            .registry
            .as_ref()
            .is_some_and(|n| !crate::registry::is_registry_name(n))
        {
            return Err(OptionsError);
        }
        let start = Instant::now();
        let mut r = Report::new("http");
        r.url = Some(base.to_string());
        r.origin = Some(base.origin().ascii_serialization());
        let mut http = Http::new(base, per, &opts.headers)?;
        http.cross_origin = opts.allow_cross_origin;
        http.max_redirects = opts.max_redirects.unwrap_or(3);
        http.max_bytes = opts.max_response_bytes.unwrap_or(524288);
        let duration = opts.max_duration_ms.unwrap_or(30000);
        if http.max_redirects > 10
            || !(1..=(16 << 20)).contains(&http.max_bytes)
            || !(1..=600000).contains(&duration)
        {
            return Err(OptionsError);
        }
        match timeout(
            Duration::from_millis(duration),
            site::inspect_site(&mut r, &mut http, &opts, &self.expect_tools),
        )
        .await
        {
            Err(_) => r.failure("doctor.transport", Fault::Timeout),
            Ok(Err(e)) => r.failure("doctor.transport", e),
            _ => {}
        }
        if opts.domain_root && !r.checks.iter().any(|c| c.id == "domain-root.mcp") {
            r.add("domain-root.mcp", "skip", "");
            r.add("domain-root.alias", "skip", "");
        }
        if opts.registry.is_some() && !r.checks.iter().any(|c| c.id == "registry.mcp") {
            r.add("registry.mcp", "skip", "")
        }
        r.add(
            "doctor.never-calls-tools",
            "pass",
            "No business tools called",
        );
        if http
            .origin_violation
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            r.add(
                "network.origin-bound",
                "fail",
                "Redirect left the allowed origin",
            );
        }
        if r.assessments.is_null() {
            let outcome = if r.incomplete {
                "incomplete"
            } else {
                "no-endpoint"
            };
            r.assess(outcome, &[], "", "", "", false);
        }
        r.duration_ms = start.elapsed().as_millis();
        Ok(r)
    }
    /// Launch a trusted MCP executable directly with literal arguments.
    pub async fn check_stdio(
        &self,
        command: &[String],
        opts: StdioOptions,
    ) -> Result<Report, OptionsError> {
        let per = self.validate()?;
        let cases = plan(opts.cases.as_deref(), &opts.allow_tools)?;
        if command.first().is_none_or(|s| {
            s.trim().is_empty()
                || cfg!(windows)
                    && !s.eq_ignore_ascii_case("npx.cmd")
                    && (s.to_lowercase().ends_with(".cmd") || s.to_lowercase().ends_with(".bat"))
        }) || command.iter().any(|s| s.contains('\0'))
            || opts
                .env
                .iter()
                .any(|k| !ENV.is_match(k) || std::env::var_os(k).is_none())
        {
            return Err(OptionsError);
        }
        let start = Instant::now();
        let mut r = Report::new("stdio");
        match Local::launch(command, &opts.env, per) {
            Ok(mut peer) => {
                if timeout(
                    (per * 2).max(Duration::from_secs(30)),
                    inspect(&mut r, &mut peer, &self.expect_tools, opts.legacy, &cases),
                )
                .await
                .is_err()
                {
                    r.failure("doctor.transport", Fault::Timeout)
                }
                peer.close().await;
            }
            Err(e) => r.failure("doctor.transport", e),
        }
        r.duration_ms = start.elapsed().as_millis();
        Ok(r)
    }
}
