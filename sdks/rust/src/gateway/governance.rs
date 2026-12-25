//! Private v1 policy snapshots. The offline summary and diff exclude names,
//! scopes and host identifiers. No business or identity handlers are invoked.
use super::*;
use crate::operations::stable_stringify;
use std::sync::{LazyLock, Mutex};

static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("governance.schema.json")).expect("embedded policy schema")
});
const COLLECTIONS: [(&str, &str); 5] = [
    ("tools", "name"),
    ("prompts", "name"),
    ("resources", "id"),
    ("skills", "id"),
    ("declarations", "tool"),
];
const AREAS: [&str; 6] = [
    "transport",
    "authentication",
    "browser",
    "approvals",
    "quota",
    "hooks",
];
const TYPES: [&str; 4] = ["request", "tool_call", "approval", "a2a_message"];
const MAX_COUNT: u64 = 9_007_199_254_740_991;

/// Only policy metadata. Never return secrets, callback references or actual grant records.
#[derive(Default)]
pub struct ApprovalSettings {
    pub required: Vec<String>,
    pub dynamic: bool,
    pub ttl_ms: u64,
    pub authenticate_approver: bool,
    pub separate_requester: bool,
    pub allow_anonymous_decisions: bool,
}

struct Counts {
    started: String,
    counts: [u64; 4],
    saturated: bool,
}
/// Thread-safe counters scoped to one process.
#[derive(Clone)]
pub struct GovernanceCounter(Arc<Mutex<Counts>>);
impl Default for GovernanceCounter {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Counts {
            started: audit_time(),
            counts: [0; 4],
            saturated: false,
        })))
    }
}
impl GovernanceCounter {
    pub fn on_event(&self, event: &Value) {
        let Some(i) = TYPES.iter().position(|&t| event["type"] == t) else {
            return;
        };
        let mut state = self.0.lock().unwrap();
        if state.counts[i] == MAX_COUNT {
            state.saturated = true
        } else {
            state.counts[i] += 1
        }
    }
    pub fn handler(&self) -> Audit {
        let c = self.clone();
        Arc::new(move |v| c.on_event(&v))
    }
    pub fn snapshot(&self) -> Value {
        let state = self.0.lock().unwrap();
        let counts = TYPES
            .into_iter()
            .zip(state.counts)
            .collect::<HashMap<_, _>>();
        json!({"source":"onEvent","coverage":"single-worker","startedAt":state.started,"endedAt":audit_time(),
               "counts":counts,"saturated":state.saturated})
    }
}

fn invalid() -> GatewayError {
    GatewayError::internal("Invalid AgentGate governance report.")
}
fn hash(s: &str) -> String {
    format!("#{}", digest(s))
}
fn identifier(v: &str) -> String {
    if (1..=200).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:*-".contains(&b))
    {
        v.into()
    } else {
        hash(v)
    }
}
fn scopes(values: &[String]) -> Vec<String> {
    let mut items = values.iter().map(|s| identifier(s)).collect::<Vec<_>>();
    items.sort();
    items.dedup();
    items
}
fn set_hash(values: &[String]) -> String {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    sorted.dedup();
    hash(&stable_stringify(&json!(sorted)))
}

impl AgentGateway {
    /// Capture the gateway's effective policy and optional host assertions and observed counts.
    pub fn build_governance_report(
        &self,
        deployment: &str,
        release: &str,
        declarations: &[Value],
        activity: Option<&Value>,
    ) -> GatewayResult {
        let o = &self.opts;
        let a = o
            .approvals
            .as_ref()
            .map(|s| s.governance_settings().ok_or_else(invalid))
            .transpose()?;
        let mode = match &a {
            Some(v) if v.dynamic => "dynamic",
            Some(v) if v.required.iter().any(|s| s == "*") => "all",
            Some(v) if !v.required.is_empty() => "listed",
            _ => "none",
        };
        let approvals=a.as_ref().map(|v|json!({"require":mode,"ttlMs":v.ttl_ms,"authenticateApprover":v.authenticate_approver,
            "separateRequester":v.separate_requester,"allowAnonymousDecisions":v.allow_anonymous_decisions}));
        let quota = if let Some(q) = &o.quota {
            let (limit, window, trust, shared) = q.governance_settings().ok_or_else(invalid)?;
            json!({"max":limit,"windowMs":window,"trustProxy":trust,"storeConfigured":shared})
        } else {
            Value::Null
        };
        let mut policy = json!({
            "transport":{"mcp":self.enabled("mcp"),"a2a":self.enabled("a2a"),"a2aScopes":scopes(&o.a2a.scopes),"explicitToolPolicy":!o.allow_implicit_policy},
            "authentication":{"required":o.required,"staticKeys":!self.keys.is_empty(),"oauth":o.oauth.is_some(),"verify":o.verify.is_some(),
                "authenticators":o.authenticators.len(),"oauthWildcardScope":o.oauth.as_ref().is_some_and(|s| s.wildcard_scope())},
            "browser":{"corsWildcard":self.origins.contains("*"),"allowPrivateNetwork":o.allow_private_network,
                       "originSet":set_hash(&o.origins),"additionalMcpHosts":set_hash(&o.allowed_hosts)},
            "approvals":approvals,"quota":quota,
            "hooks":{"audit":o.on_event.is_some(),"beforeToolCall":o.before.is_some(),"afterToolCall":o.after.is_some()},
            "skills":self.skills.registrations().iter().map(|(key,owner,_)|json!({"id":identifier(key),"owner":identifier(owner)})).collect::<Vec<_>>(),
        });
        for (&kind, reg) in &self.entries {
            let mut items = vec![];
            for (key, owner, entry) in reg.registrations() {
                let mut row = json!({"owner":identifier(&owner),"scopes":scopes(&entry.scopes),"consistent":true});
                if kind == "resources" {
                    row["id"] = hash(&key).into()
                } else {
                    row["name"] = identifier(&key).into()
                }
                if kind == "tools" {
                    let info = &entry.info;
                    let label = info["title"]
                        .as_str()
                        .or_else(|| info["annotations"]["title"].as_str());
                    let required = info["requiresApproval"] == true;
                    let guarded = required
                        || mode == "all"
                        || mode == "listed"
                            && a.as_ref().is_some_and(|v| v.required.contains(&key));
                    row["titleDigest"] = json!(label.map(hash));
                    row["readOnlyHint"] = info["annotations"]["readOnlyHint"].clone();
                    row["access"] = json!(if !entry.scopes.is_empty() {
                        "scoped"
                    } else if info["public"] == true {
                        "public"
                    } else {
                        "legacy"
                    });
                    row["requiresApproval"] = required.into();
                    row["approval"] = json!(if guarded {
                        "required"
                    } else if mode == "dynamic" {
                        "conditional"
                    } else {
                        "none"
                    });
                }
                items.push(row)
            }
            policy[kind] = items.into();
        }
        read_governance_report(&json!({
            "schemaVersion":1,"kind":"agentgate-governance","source":"gateway","agentgate":env!("CARGO_PKG_VERSION"),
            "deployment":deployment,"release":release,"capturedAt":audit_time(),"policy":policy,
            "activity":activity,"declarations":declarations,
            "limitations":{"businessEffects":"unverified","events":"best-effort","dynamicRules":"unevaluated"}
        }))
    }
}
fn rows<'a>(r: &'a Value, area: &str) -> &'a [Value] {
    let obj = if area == "declarations" {
        r
    } else {
        &r["policy"]
    };
    obj[area].as_array().unwrap()
}
fn inconsistent(r: &Value) -> usize {
    ["tools", "prompts", "resources"]
        .into_iter()
        .flat_map(|a| rows(r, a))
        .filter(|v| v["consistent"] == false)
        .count()
}
fn sort_scopes(v: &mut Value) {
    if let Some(a) = v.as_array_mut() {
        a.sort_by(|x, y| x.as_str().cmp(&y.as_str()))
    }
}
/// Read a detached artifact and validate the policy relationships as well as the schema.
pub fn read_governance_report(input: &Value) -> GatewayResult {
    schema::validate(&SCHEMA, input, true).map_err(|_| invalid())?;
    let mut r = input.clone();
    sort_scopes(&mut r["policy"]["transport"]["a2aScopes"]);
    for (area, key) in COLLECTIONS {
        let parent = if area == "declarations" {
            &mut r
        } else {
            &mut r["policy"]
        };
        let list = parent[area].as_array_mut().ok_or_else(invalid)?;
        list.sort_by(|x, y| x[key].as_str().cmp(&y[key].as_str()));
        if list.windows(2).any(|pair| pair[0][key] == pair[1][key]) {
            return Err(invalid());
        }
        for v in list {
            if let Some(sc) = v.get_mut("scopes") {
                sort_scopes(sc)
            }
        }
    }
    let p = &r["policy"];
    let mode = &p["approvals"]["require"];
    let mut names = HashSet::new();
    for t in rows(&r, "tools") {
        names.insert(t["name"].as_str().ok_or_else(invalid)?);
        let scoped = t["scopes"].as_array().is_some_and(|l| !l.is_empty());
        if (t["access"] == "scoped") != scoped
            || t["consistent"] == true
                && p["transport"]["explicitToolPolicy"] == true
                && t["access"] == "legacy"
        {
            return Err(invalid());
        }
        let valid = if t["requiresApproval"] == true || mode == "all" {
            !mode.is_null() && t["approval"] == "required"
        } else if mode == "dynamic" {
            t["approval"] == "conditional"
        } else if mode == "listed" {
            t["approval"] != "conditional"
        } else {
            t["approval"] == "none"
        };
        if !valid {
            return Err(invalid());
        }
    }
    if rows(&r, "declarations")
        .iter()
        .any(|d| !names.contains(str_field(d, "tool")))
        || r["activity"]["startedAt"].as_str() > r["activity"]["endedAt"].as_str()
    {
        return Err(invalid());
    }
    Ok(r)
}
/// Return redacted totals and observation coverage only.
pub fn summarize_governance_report(input: &Value) -> GatewayResult {
    let r = read_governance_report(input)?;
    let n = inconsistent(&r);
    let p = &r["policy"];
    let group = |area: &str| {
        let items = rows(&r, area);
        json!({"total":items.len(),"scoped":items.iter().filter(|v|v["scopes"].as_array().is_some_and(|l|!l.is_empty())).count()})
    };
    let tools = rows(&r, "tools");
    let count = |field: &str, v: &str| tools.iter().filter(|t| t[field] == v).count();
    Ok(json!({
        "schemaVersion":1,"kind":"agentgate-governance-summary","ok":n==0,"inconsistent":n,
        "tools":{"total":tools.len(),"public":count("access","public"),"scoped":count("access","scoped"),"legacy":count("access","legacy"),
                 "approvalRequired":count("approval","required"),"conditional":count("approval","conditional")},
        "prompts":group("prompts"),"resources":group("resources"),"skills":rows(&r,"skills").len(),
        "authenticationRequired":p["authentication"]["required"],"explicitToolPolicy":p["transport"]["explicitToolPolicy"],
        "quota":!p["quota"].is_null(),"declarations":rows(&r,"declarations").len(),"activity":r["activity"],"limitations":r["limitations"]
    }))
}
#[derive(Default)]
struct Changes(Vec<Value>);
impl Changes {
    fn add(&mut self, area: &str, key: &str, count: usize) {
        if let Some(row) = self
            .0
            .iter_mut()
            .find(|v| v["area"] == area && v["field"] == key)
        {
            row["count"] = json!(row["count"].as_u64().unwrap() + count as u64)
        } else {
            self.0.push(json!({"area":area,"field":key,"count":count}))
        }
    }
    fn fields(&mut self, area: &str, x: &Value, y: &Value) {
        if x.is_null() || y.is_null() {
            if x != y {
                self.add(area, "configured", 1)
            }
            return;
        }
        for name in SCHEMA["$defs"][area]["required"].as_array().unwrap() {
            let key = name.as_str().unwrap();
            if x[key] != y[key] {
                self.add(area, key, 1)
            }
        }
    }
}
/// Count changes for a single deployment, never returning policy values.
pub fn compare_governance_reports(approved: &Value, candidate: &Value) -> GatewayResult {
    let a = read_governance_report(approved)?;
    let b = read_governance_report(candidate)?;
    if a["deployment"] != b["deployment"] {
        return Err(invalid());
    }
    let mut changes = Changes::default();
    for area in AREAS {
        changes.fields(area, &a["policy"][area], &b["policy"][area])
    }
    for (area, key) in COLLECTIONS {
        let mut current: HashMap<&str, &Value> = rows(&b, area)
            .iter()
            .map(|v| (str_field(v, key), v))
            .collect();
        for item in rows(&a, area) {
            if let Some(matching) = current.remove(str_field(item, key)) {
                changes.fields(area, item, matching)
            } else {
                changes.add(area, "removed", 1)
            }
        }
        if !current.is_empty() {
            changes.add(area, "added", current.len())
        }
    }
    let n = inconsistent(&a) + inconsistent(&b);
    Ok(
        json!({"schemaVersion":1,"kind":"agentgate-governance-diff","inconsistent":n,"ok":n==0&&changes.0.is_empty(),"changes":changes.0}),
    )
}
