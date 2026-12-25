//! Private, versioned fingerprints. Capture is separated from approval.
//! Only digests, short identifiers and the four advisory flags enter an artifact.
use super::{Doctor, Http, Report, SiteOptions, cases::decode, protocol::Tools, resolve, site};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
    time::Duration,
};
use url::Url;

const HINTS: [&str; 4] = [
    "readOnlyHint",
    "destructiveHint",
    "idempotentHint",
    "openWorldHint",
];
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9._-]{1,128}$").unwrap());
static PROFILE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$").unwrap());
static SERVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.@/ -]{1,200}$").unwrap());
static VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$").unwrap());
static HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^sha256:[a-f0-9]{64}$").unwrap());

/// One named caller. Capture with credentials requires an explicit endpoint.
#[derive(Default)]
pub struct BaselineOptions {
    pub profile: String,
    pub endpoint: Option<String>,
    pub headers: BTreeMap<String, String>,
}

/// A safe diagnostic without an endpoint, key, tool schema or message body.
#[derive(Debug)]
pub struct BaselineError {
    pub status: &'static str,
    pub reason: &'static str,
}
impl std::fmt::Display for BaselineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.reason)
    }
}
impl std::error::Error for BaselineError {}

#[derive(Default)]
pub(super) struct Evidence {
    pub pin: Option<Url>,
    pub card: String,
    pub info: Value,
    pub tools: Tools,
    pub blocked: Option<&'static str>,
}
fn invalid(reason: &'static str) -> BaselineError {
    BaselineError {
        status: "inconclusive",
        reason,
    }
}
fn blocked(reason: &'static str) -> BaselineError {
    BaselineError {
        status: "blocked",
        reason,
    }
}
fn fixed(value: &str) -> Result<Url, BaselineError> {
    resolve(None,value).filter(|u|(u.scheme()=="https"||matches!(u.host_str(),Some("localhost"|"127.0.0.1"|"[::1]")))
        &&u.port()!=Some(0)&&!u.path().contains("//")&&u.path().bytes().all(|b|b.is_ascii_alphanumeric()||b"._~/-".contains(&b))
        &&(u.as_str()==value||u.origin().ascii_serialization()==value))
        .ok_or_else(||invalid("expected a fixed HTTPS or loopback HTTP URL without credentials, query or fragment"))
}
fn ordinal(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
pub(crate) fn canonical(v: &Value, context: &str) -> String {
    encode(v, context, false)
}

/// Keep the exact digits of Rust integers in financial and operation identities.
/// Baselines continue to use ECMAScript number serialization for interoperability.
pub(crate) fn argument_json(v: &Value) -> String {
    encode(v, "data", true)
}

fn encode(v: &Value, context: &str, exact_ints: bool) -> String {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort_by(|a, b| ordinal(a, b));
            let items = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        json!(k),
                        encode(&map[k], site::contract_context(context, k), exact_ints)
                    )
                })
                .collect::<Vec<_>>();
            format!("{{{}}}", items.join(","))
        }
        Value::Array(values) => {
            let child = if matches!(context, "schema" | "schemas") {
                "schema"
            } else {
                "data"
            };
            let mut parts: Vec<_> = values
                .iter()
                .map(|v| encode(v, child, exact_ints))
                .collect();
            if matches!(context, "values" | "schemas") {
                parts.sort_by(|a, b| ordinal(a, b));
            }
            format!("[{}]", parts.join(","))
        }
        Value::Number(n) if exact_ints && (n.is_i64() || n.is_u64()) => n.to_string(),
        Value::Number(n) => {
            // serde_json's serializer provides shortest round-trippable digits.
            // Normalize exponent cutoffs, trailing .0 and negative zero to JS.
            let f = n.as_f64().expect("finite JSON number");
            if f == 0.0 {
                return "0".into();
            }
            let digits = json!(f).to_string();
            if let Some((m, e)) = digits.split_once('e') {
                let e = e.parse::<i32>().expect("JSON exponent");
                if !(-6..21).contains(&e) {
                    return format!("{m}e{e:+}");
                }
                let mantissa = m.trim_start_matches('-').replace('.', "");
                let sign = if f < 0.0 { "-" } else { "" };
                if e < 0 {
                    return format!("{sign}0.{}{mantissa}", "0".repeat((-1 - e) as usize));
                }
                let pos = e as usize + 1;
                if mantissa.len() <= pos {
                    return format!("{sign}{mantissa}{}", "0".repeat(pos - mantissa.len()));
                }
                return format!("{sign}{}.{}", &mantissa[..pos], &mantissa[pos..]);
            }
            digits.trim_end_matches(".0").into()
        }
        _ => v.to_string(),
    }
}
fn digest(v: &Value, mode: &str) -> String {
    use std::fmt::Write;
    let mut out = String::from("sha256:");
    for byte in Sha256::digest(canonical(v, mode).as_bytes()) {
        write!(out, "{byte:02x}").expect("cannot fail for a String");
    }
    out
}
fn text_hash(v: &Value, key: &str) -> Result<Option<String>, BaselineError> {
    match v.get(key) {
        None => Ok(None),
        Some(s) if s.is_string() => Ok(Some(digest(s, "data"))),
        _ => Err(invalid("invalid text in the advertised contract")),
    }
}

fn fingerprint(name: &str, t: &Value) -> Result<Value, BaselineError> {
    let annotations = t["annotations"].as_object().map(|a| {
        let mut rest = a.clone();
        let mut flags = json!({});
        for k in HINTS {
            flags[k] = rest.remove(k).unwrap_or_default();
        }
        flags["other"] = digest(&Value::Object(rest), "data").into();
        flags
    });
    Ok(
        json!({"name":name,"inputSchema":digest(&t["inputSchema"],"schema"),
        "outputSchema":t.get("outputSchema").map(|v|digest(v,"schema")),
        "title":text_hash(t,"title")?,"description":text_hash(t,"description")?,"annotations":annotations}),
    )
}

fn fields(b: &Value, names: &str) -> bool {
    b.as_object().is_some_and(|m| {
        m.len() == names.split_whitespace().count()
            && names.split_whitespace().all(|k| m.contains_key(k))
    })
}
fn valid(b: &Value) -> bool {
    let matches = |v: &Value, pattern: &Regex| v.as_str().is_some_and(|s| pattern.is_match(s));
    let optional = |v: &Value, pattern: &Regex| v.is_null() || matches(v, pattern);
    if !fields(
        b,
        "kind schemaVersion normalizationVersion agentgate siteUrl endpoint profile auth serverName serverVersion registryVersion protocolVersion instructions tools",
    ) || b["kind"] != "agentgate-baseline"
        || b["schemaVersion"] != 1
        || b["normalizationVersion"] != 1
        || !matches(&b["profile"], &PROFILE)
        || !matches(&b["agentgate"], &VERSION)
        || !matches(&b["protocolVersion"], &VERSION)
        || !matches!(
            b["auth"].as_str(),
            Some("anonymous" | "authorization" | "x-api-key")
        )
        || !optional(&b["serverName"], &SERVER)
        || !optional(&b["serverVersion"], &VERSION)
        || !b["registryVersion"].is_null()
        || !optional(&b["instructions"], &HASH)
    {
        return false;
    }
    let parsed = |k: &str| {
        b[k].as_str()
            .and_then(|s| fixed(s).ok().filter(|u| u.as_str() == s))
    };
    let (Some(site), Some(endpoint)) = (parsed("siteUrl"), parsed("endpoint")) else {
        return false;
    };
    if site.origin() != endpoint.origin() {
        return false;
    }
    let mut seen = BTreeSet::new();
    b["tools"].as_array().is_some_and(|items| {
        items.len() <= 4096
            && items.iter().all(|t| {
                let a = &t["annotations"];
                fields(
                    t,
                    "name inputSchema outputSchema title description annotations",
                ) && matches(&t["name"], &NAME)
                    && seen.insert(t["name"].as_str())
                    && matches(&t["inputSchema"], &HASH)
                    && ["outputSchema", "title", "description"]
                        .iter()
                        .all(|k| optional(&t[k], &HASH))
                    && (a.is_null()
                        || fields(
                            a,
                            "readOnlyHint destructiveHint idempotentHint openWorldHint other",
                        ) && matches(&a["other"], &HASH)
                            && HINTS.iter().all(|k| a[k].is_null() || a[k].is_boolean()))
            })
    })
}

fn check_labels<'a>(
    values: impl IntoIterator<Item = &'a str>,
    secret: &str,
) -> Result<(), BaselineError> {
    if !secret.is_empty()
        && values
            .into_iter()
            .any(|v| v == secret || secret.len() >= 4 && v.contains(secret))
    {
        return Err(invalid("credential material in an identifier"));
    }
    Ok(())
}

impl Doctor {
    /// Return a candidate. Does not create files, approve changes or invoke tools.
    pub async fn capture_baseline(
        &self,
        target: &str,
        opts: BaselineOptions,
    ) -> Result<Value, BaselineError> {
        self.collect_baseline(target, opts, None).await
    }
    async fn collect_baseline(
        &self,
        target: &str,
        mut opts: BaselineOptions,
        prior: Option<&Value>,
    ) -> Result<Value, BaselineError> {
        let per = self
            .validate()
            .map_err(|_| invalid("invalid Doctor limits"))?;
        let root = fixed(target)?;
        let mut pin = opts.endpoint.as_deref().map(fixed).transpose()?;
        if !self.expect_tools.is_empty()
            || !PROFILE.is_match(&opts.profile)
            || opts.headers.len() > 1
        {
            return Err(invalid(
                "expected a short caller profile and at most one credential header",
            ));
        }
        let mut auth = "anonymous".to_owned();
        let mut secret = String::new();
        if let Some((k, v)) = opts.headers.iter_mut().next() {
            auth = k.to_ascii_lowercase();
            if !matches!(auth.as_str(), "authorization" | "x-api-key")
                || v.trim().is_empty()
                || !v.bytes().all(|b| (32..=126).contains(&b))
            {
                return Err(invalid("expected one credential header"));
            }
            *v = v.trim().to_owned();
            secret = if auth == "authorization" {
                v.split_once(' ').map_or(v.as_str(), |(_, s)| s.trim())
            } else {
                v
            }
            .to_owned();
        }
        if let Some(previous) = prior {
            if previous["profile"] != opts.profile
                || previous["auth"] != auth
                || previous["siteUrl"] != root.as_str()
                || pin
                    .as_ref()
                    .is_some_and(|p| previous["endpoint"] != p.as_str())
            {
                return Err(invalid("site, endpoint pin or caller profile differs"));
            }
            pin = Some(fixed(previous["endpoint"].as_str().unwrap_or_default())?);
            check_labels(
                previous["tools"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v["name"].as_str()),
                &secret,
            )?;
        }
        if pin.as_ref().is_some_and(|p| p.origin() != root.origin())
            || !secret.is_empty() && pin.is_none()
        {
            return Err(invalid(
                "credentialed capture requires a fixed same-origin endpoint",
            ));
        }
        check_labels(
            [
                root.as_str(),
                &opts.profile,
                pin.as_ref().map_or("", Url::as_str),
            ],
            &secret,
        )?;
        let mut h = Http::new(root.clone(), per, &opts.headers)
            .map_err(|_| invalid("invalid HTTP settings"))?;
        h.contract = Some(Evidence {
            pin,
            card: format!(
                "{}/.well-known/mcp-server-card.json",
                root.as_str().trim_end_matches('/')
            ),
            ..Default::default()
        });
        let mut report = Report::new("http");
        let inspected = tokio::time::timeout(
            (per * 2).max(Duration::from_secs(30)),
            site::inspect_site(&mut report, &mut h, &SiteOptions::default(), &[]),
        )
        .await;
        let c = h
            .contract
            .take()
            .ok_or_else(|| invalid("missing evidence"))?;
        if let Some(reason) = c.blocked {
            return Err(blocked(reason));
        }
        if c.pin.is_some() && h.endpoint.is_some() && c.pin != h.endpoint {
            return Err(blocked("MCP endpoint changed"));
        }
        if !matches!(inspected, Ok(Ok(())))
            || report.incomplete
            || report.handshake.is_null()
            || !report
                .checks
                .iter()
                .any(|f| f.id == "mcp.tools-list" && matches!(f.status, "pass" | "warn"))
        {
            return Err(invalid("incomplete MCP evidence"));
        }
        if !report.ok {
            return Err(blocked(
                "Doctor checks failed. Run Doctor to review the findings.",
            ));
        }
        let server = c
            .info
            .get("serverInfo")
            .unwrap_or(&c.info["_meta"]["io.modelcontextprotocol/serverInfo"]);
        let tools = c
            .tools
            .iter()
            .map(|(name, t)| fingerprint(name, t))
            .collect::<Result<Vec<_>, _>>()?;
        let result = json!({"kind":"agentgate-baseline","schemaVersion":1,"normalizationVersion":1,"agentgate":env!("CARGO_PKG_VERSION"),
            "siteUrl":root.as_str(),"endpoint":h.endpoint.as_ref().map(Url::as_str),
            "profile":opts.profile,"auth":auth,"serverName":server["name"],"serverVersion":server["version"],"registryVersion":null,
            "protocolVersion":report.handshake["protocolVersion"],"instructions":text_hash(&c.info,"instructions")?,"tools":tools});
        if !valid(&result) {
            return Err(invalid("invalid or unsupported baseline"));
        }
        for sensitive in [&secret[..], h.session.as_deref().unwrap_or_default()] {
            check_labels(
                c.tools.keys().map(String::as_str).chain(
                    ["serverName", "serverVersion", "protocolVersion"]
                        .iter()
                        .filter_map(|k| result[k].as_str()),
                ),
                sensitive,
            )?;
        }
        Ok(result)
    }

    /// Validate a reviewed UTF-8 artifact before connecting. Never updates it.
    pub async fn compare_baseline(
        &self,
        target: &str,
        approved: &[u8],
        opts: BaselineOptions,
    ) -> Value {
        let result = |state: &str, reason: &str, changes: Value| {
            json!({"kind":"agentgate-baseline-comparison","schemaVersion":1,
            "status":state,"reason":reason,"changes":changes,"toolCalls":0})
        };
        if approved.len() > 4 << 20 {
            return result("inconclusive", "baseline exceeds the file limit", json!([]));
        }
        let Some(prior) = decode(approved).ok().filter(valid) else {
            return result("inconclusive", "invalid or unsupported baseline", json!([]));
        };
        let live = match self.collect_baseline(target, opts, Some(&prior)).await {
            Ok(v) => v,
            Err(e) => return result(e.status, e.reason, json!([])),
        };
        if live["serverName"] != prior["serverName"] {
            return result(
                "blocked",
                "server identity changed",
                json!([{"field":"serverName"}]),
            );
        }
        if live["protocolVersion"] != prior["protocolVersion"] {
            return result(
                "review",
                "negotiated protocol changed. Review before comparing contracts.",
                json!([{"field":"protocolVersion"}]),
            );
        }
        let changes = differences(&prior, &live);
        if changes.is_empty() {
            result("pass", "MCP contract matches", json!([]))
        } else {
            result("review", "MCP contract changed", Value::Array(changes))
        }
    }
}

fn differences(old: &Value, new: &Value) -> Vec<Value> {
    fn index(doc: &Value) -> BTreeMap<&str, &Value> {
        doc["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| Some((v["name"].as_str()?, v)))
            .collect()
    }
    let mut changes = Vec::new();
    for k in ["serverVersion", "instructions"] {
        if old[k] != new[k] {
            changes.push(json!({"field":k}))
        }
    }
    let (before, after) = (index(old), index(new));
    for name in before
        .keys()
        .chain(after.keys())
        .copied()
        .collect::<BTreeSet<_>>()
    {
        let (Some(a), Some(b)) = (before.get(name), after.get(name)) else {
            let field = if before.contains_key(name) {
                "removed"
            } else {
                "added"
            };
            changes.push(json!({"tool":name,"field":field}));
            continue;
        };
        for k in ["title", "description", "inputSchema", "outputSchema"] {
            if a[k] != b[k] {
                changes.push(json!({"tool":name,"field":k}))
            }
        }
        let (x, y) = (&a["annotations"], &b["annotations"]);
        if x["other"] != y["other"] {
            changes.push(json!({"tool":name,"field":"annotations"}))
        }
        for key in HINTS {
            if x[key] != y[key] {
                changes.push(json!({"tool":name,"field":format!("annotations.{key}"),"before":x[key],"after":y[key]}))
            }
        }
    }
    changes
}
