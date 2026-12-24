use super::*;
use crate::doctor::baseline::canonical;
use chrono::{DateTime, SecondsFormat};

struct State {
    deployment: String,
    metadata: HashMap<String, Value>,
    plan: Option<Value>,
    report: Option<Value>,
}
/// One recorder per startup. Clones point to the same recorder.
/// Plan and snapshot return detached evidence with no raw endpoint URLs.
#[derive(Clone)]
pub struct FederationInventory(Arc<Mutex<State>>);
fn hash(s: &str) -> String {
    format!("sha256:{}", digest(s))
}
fn identifier(s: &str) -> String {
    if (1..=160).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
    {
        s.into()
    } else {
        format!("#{}", hash(s))
    }
}
fn scopes<'a>(items: impl Iterator<Item = &'a str>) -> BTreeSet<String> {
    items.map(identifier).collect()
}
fn label(s: &str) -> GatewayResult<String> {
    check(
        (1..=96).contains(&s.len())
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b" _.:#-".contains(&c)),
    )?;
    Ok(s.into())
}
fn review(v: &Value) -> GatewayResult {
    check(v.is_object())?;
    let mut r = json!({"credentialStatus":"unknown","reviewStatus":"unknown"});
    for key in ["owner", "reviewRef", "dataClass"] {
        if v.get(key).is_some() {
            r[key] = label(str_field(v, key))?.into()
        }
    }
    let date =
        Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$")
            .unwrap();
    for key in ["reviewedAt", "expiresAt"] {
        if v.get(key).is_some() {
            let text = str_field(v, key);
            check(date.is_match(text) && &text[17..19] != "60")?;
            r[key] = DateTime::parse_from_rfc3339(text)
                .map_err(|_| invalid())?
                .to_rfc3339_opts(SecondsFormat::Millis, true)
                .into()
        }
    }
    for key in ["credentialStatus", "reviewStatus"] {
        if let Some(value) = v.get(key) {
            r[key] = value.clone()
        }
    }
    check(
        matches!(
            str_field(&r, "credentialStatus"),
            "active" | "revoked" | "not-applicable" | "unknown"
        ) && matches!(
            str_field(&r, "reviewStatus"),
            "approved" | "pending" | "retired" | "unknown"
        ),
    )?;
    Ok(r)
}
fn valid_key(key: &str) -> bool {
    let Some((protocol, name)) = key.split_once(':') else {
        return false;
    };
    matches!(protocol, "mcp" | "a2a")
        && (1..=48).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
fn valid_hash(v: &Value) -> bool {
    v.as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .is_some_and(|h| {
            h.len() == 64
                && h.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}
impl FederationInventory {
    pub fn new(options: &Value) -> GatewayResult<Self> {
        let deployment = label(str_field(options, "deployment"))?;
        let mut metadata = HashMap::new();
        if let Some(data) = options.get("metadata") {
            for (key, item) in data.as_object().ok_or_else(invalid)? {
                check(valid_key(key))?;
                metadata.insert(key.clone(), review(item)?);
            }
        }
        Ok(Self(Arc::new(Mutex::new(State {
            deployment,
            metadata,
            plan: None,
            report: None,
        }))))
    }
    pub(super) fn begin(&self, o: &Options, sources: &Peers) -> GatewayResult<()> {
        let mut state = self.0.lock().unwrap();
        check(state.report.is_none())?;
        let records = sources
            .iter()
            .map(|p| p.record(o, &state.metadata))
            .collect::<Vec<_>>();
        let mut v = json!({"kind":"agentgate-federation-inventory","schemaVersion":1,"agentgate":env!("CARGO_PKG_VERSION"),
 "deployment":state.deployment,"status":"planned","capturedAt":audit_time(),"sources":records});
        state.plan = Some(v.clone());
        v["status"] = "initializing".into();
        state.report = Some(v);
        Ok(())
    }
    pub(super) fn finish(&self, status: &str) {
        let mut state = self.0.lock().unwrap();
        if let Some(r) = &mut state.report {
            r["status"] = status.into();
            for s in r["sources"].as_array_mut().unwrap() {
                if s["status"] == "configured" {
                    s["status"] = match status {
                        "ready" => "imported",
                        "disabled" => "disabled",
                        _ => "not-imported",
                    }
                    .into()
                }
            }
        }
    }
    pub fn plan(&self) -> GatewayResult {
        self.0.lock().unwrap().plan.clone().ok_or_else(invalid)
    }
    pub fn snapshot(&self) -> GatewayResult {
        self.0.lock().unwrap().report.clone().ok_or_else(invalid)
    }
    pub fn summary(&self) -> GatewayResult {
        let r = self.snapshot()?;
        let rows = r["sources"].as_array().unwrap();
        let mut out = json!({"status":r["status"],"configured":rows.len()});
        for status in ["imported", "failed", "disabled"] {
            out[status] = json!(rows.iter().filter(|s| s["status"] == status).count())
        }
        Ok(out)
    }
}

impl Peer {
    fn operation(&self, o: &Options, key: &str) -> Value {
        let local = format!("{}__{key}", self.namespace);
        let mut entry = json!({"remoteName":identifier(key),"localName":identifier(&local),"approval":"not-applicable"});
        let raw = &self.source.config;
        let policy = if self.protocol == "mcp" {
            let tool = &raw["tools"][key];
            let gate = o.approvals.as_ref().and_then(|a| a.governance_settings());
            entry["approval"] = if tool["requiresApproval"] == true
                || gate
                    .as_ref()
                    .is_some_and(|a| a.required.iter().any(|k| k == "*" || k == &local))
            {
                "required"
            } else if gate.map_or(o.approvals.is_some(), |a| a.dynamic) {
                "conditional"
            } else {
                "not-required"
            }
            .into();
            if let Some(hints) = tool["annotations"].as_object() {
                let mut copy = hints.clone();
                if let Some(Value::String(title)) = copy.remove("title") {
                    entry["titleFingerprint"] = hash(&title).into()
                }
                entry["annotations"] = Value::Object(copy);
            }
            tool
        } else {
            raw
        };
        entry["access"] = if policy["public"] == true {
            "public"
        } else {
            "scoped"
        }
        .into();
        entry["scopes"] = json!(scopes(
            policy["scopes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
        ));
        entry
    }
    fn record(&self, o: &Options, metadata: &HashMap<String, Value>) -> Value {
        let raw = &self.source.config;
        let mut names: Vec<_> = if self.protocol == "mcp" {
            raw["tools"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect()
        } else {
            raw["skills"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect()
        };
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let operations = names
            .into_iter()
            .map(|k| self.operation(o, k))
            .collect::<Vec<_>>();
        let meta = metadata
            .get(&format!("{}:{}", self.protocol, self.namespace))
            .cloned()
            .unwrap_or_else(|| json!({"credentialStatus":"unknown","reviewStatus":"unknown"}));
        let transport = if self.controls.allowed_origins.is_some() {
            "restricted-https"
        } else if self.source.transport.is_some() {
            "custom"
        } else {
            "default"
        };
        let switch = if self.controls.check.is_some() {
            "dynamic"
        } else {
            match self.controls.enabled {
                Some(true) => "enabled",
                Some(false) => "disabled",
                None => "unconfigured",
            }
        };
        let dest = json!([self.url.as_str(), self.card.as_ref().map(Url::as_str)]).to_string();
        let global = if self.protocol == "a2a" {
            scopes(o.a2a.scopes.iter().map(String::as_str))
        } else {
            BTreeSet::new()
        };
        json!({"protocol":self.protocol,"namespace":self.namespace,"operations":operations,"metadata":meta,"status":"configured",
 "configuredProtocol":self.version,"observedProtocol":null,"protocolEvidence":"unknown","reportedVersion":null,
 "destinationFingerprint":hash(&dest),"contractFingerprint":null,"transport":transport,"switchMode":switch,"serviceHeaders":self.source.headers.is_some(),
 "authenticationRequired":o.required,"gatewayScopes":global,"lastSwitch":null,"lastExchange":null})
    }
    pub(super) fn update(&self, fields: Value) {
        if let Some((i, n)) = &self.record
            && let Some(r) = &mut i.0.lock().unwrap().report
        {
            for (k, v) in fields.as_object().unwrap() {
                r["sources"][*n][k] = v.clone()
            }
        }
    }
    pub(super) fn version_seen(&self, protocol: &str, version: &str, negotiated: bool) {
        if self.record.is_none() {
            return;
        }
        let mut changes = json!({});
        if Regex::new(r"^[0-9][0-9.-]{0,23}$")
            .unwrap()
            .is_match(protocol)
        {
            changes["observedProtocol"] = protocol.into();
            changes["protocolEvidence"] = if negotiated {
                "negotiated"
            } else {
                "advertised"
            }
            .into();
        }
        if version.len() <= 64
            && Regex::new(r"^v?[0-9]+(\.[0-9]+){0,3}([-+][a-zA-Z0-9_.+-]+)?$")
                .unwrap()
                .is_match(version)
        {
            changes["reportedVersion"] = version.into()
        }
        self.update(changes)
    }
    pub(super) fn contracts<'a>(&self, items: impl Iterator<Item = &'a Value>) {
        if self.record.is_none() {
            return;
        }
        let mut parts = items
            .map(|v| {
                if let Some(schema) = v.get("inputSchema") {
                    json!([
                        v["name"],
                        v["title"],
                        v["description"],
                        canonical(schema, "schema"),
                        v.get("outputSchema").map(|d| canonical(d, "schema"))
                    ])
                } else {
                    json!([v["id"], v["name"], v["description"], v["tags"]])
                }
                .to_string()
            })
            .collect::<Vec<_>>();
        parts.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        self.update(json!({"contractFingerprint":hash(&json!(parts).to_string())}))
    }
}
type Rows<'a> = BTreeMap<String, &'a Value>;
fn operations(value: &Value) -> GatewayResult<Rows<'_>> {
    let mut result = BTreeMap::new();
    if value.is_null() {
        return Ok(result);
    }
    for op in value["operations"].as_array().ok_or_else(invalid)? {
        let name = op["localName"].as_str().ok_or_else(invalid)?;
        check(result.insert(name.into(), op).is_none())?;
    }
    check(!result.is_empty())?;
    Ok(result)
}
fn index(report: &Value) -> GatewayResult<(Rows<'_>, bool)> {
    let status = str_field(report, "status");
    check(
        report["kind"] == "agentgate-federation-inventory"
            && report["schemaVersion"] == 1
            && matches!(
                status,
                "planned" | "initializing" | "failed" | "ready" | "disabled"
            ),
    )?;
    label(str_field(report, "deployment"))?;
    let mut rows = BTreeMap::new();
    let mut partial = !matches!(status, "planned" | "ready");
    for s in report["sources"].as_array().ok_or_else(invalid)? {
        let key = format!("{}:{}", str_field(s, "protocol"), str_field(s, "namespace"));
        check(
            valid_key(&key)
                && valid_hash(&s["destinationFingerprint"])
                && rows.insert(key, s).is_none(),
        )?;
        operations(s)?;
        partial |= if status == "planned" {
            s["status"] != "configured"
        } else {
            s["status"] != "imported" || !valid_hash(&s["contractFingerprint"])
        };
    }
    Ok((rows, partial))
}

pub fn compare_federation_inventories(approved: &Value, candidate: &Value) -> GatewayResult {
    let (a, p) = index(approved)?;
    let (b, q) = index(candidate)?;
    check(approved["deployment"] == candidate["deployment"])?;
    let plans = approved["status"] == "planned" || candidate["status"] == "planned";
    let mut review = p || q;
    let mut changes = vec![];
    for key in a.keys().chain(b.keys()).collect::<BTreeSet<_>>() {
        let x = a.get(key).copied().unwrap_or(&Value::Null);
        let y = b.get(key).copied().unwrap_or(&Value::Null);
        let prev = operations(x)?;
        let next = operations(y)?;
        let added: Vec<_> = next.keys().filter(|k| !prev.contains_key(*k)).collect();
        let removed: Vec<_> = prev.keys().filter(|k| !next.contains_key(*k)).collect();
        let mut fields = vec![];
        let mut mark = |name: &'static str| {
            if !fields.contains(&name) {
                fields.push(name)
            }
            review |= name != "metadata";
        };
        if x.is_null() || y.is_null() {
            mark(if x.is_null() { "added" } else { "removed" })
        } else {
            if x["destinationFingerprint"] != y["destinationFingerprint"] {
                mark("destination")
            }
            if !added.is_empty() || !removed.is_empty() {
                mark("selection")
            }
            let mut diff = |name, l: &Value, r: &Value, keys: &str| {
                if keys.split_whitespace().any(|k| l[k] != r[k]) {
                    mark(name)
                }
            };
            diff("access", x, y, "authenticationRequired gatewayScopes");
            for (name, old) in &prev {
                if let Some(current) = next.get(name) {
                    diff("selection", old, current, "remoteName");
                    diff("access", old, current, "access scopes");
                    diff("approval", old, current, "approval");
                    diff("annotations", old, current, "annotations titleFingerprint");
                }
            }
            diff("transport", x, y, "transport serviceHeaders");
            diff("switch", x, y, "switchMode");
            diff("protocol", x, y, "configuredProtocol");
            if !plans {
                diff("availability", x, y, "status");
                diff("protocol", x, y, "observedProtocol protocolEvidence");
                diff("contract", x, y, "contractFingerprint");
                diff("version", x, y, "reportedVersion");
            }
            diff("metadata", x, y, "metadata");
        }
        if !fields.is_empty() {
            let (protocol, namespace) = key.split_once(':').unwrap();
            changes.push(json!({"protocol":protocol,"namespace":namespace,"fields":fields,"addedOperations":added,"removedOperations":removed}));
        }
    }
    Ok(
        json!({"coverage":if plans{"plan"}else{"imports"},"incomplete":p||q,"reviewRequired":review,"changes":changes}),
    )
}
