//! Approval records, authenticated review forms and MCP continuations.
use super::*;
use crate::{
    operations::hash_arguments,
    state::{SharedStore, StoreResult},
};
use base64::prelude::*;
use hmac::{Hmac, KeyInit, Mac};
use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone)]
pub struct ApprovalRequest {
    pub id: String,
    pub url: String,
    pub tool: String,
    pub principal: Principal,
    pub arguments: Value,
    pub expires_at: Option<i64>,
}
pub type Deliver =
    Arc<dyn Fn(ApprovalRequest) -> BoxFuture<'static, GatewayResult<Option<Value>>> + Send + Sync>;
pub type Approver = Arc<
    dyn Fn(Arc<HttpRequest>, Value) -> BoxFuture<'static, GatewayResult<Option<Principal>>>
        + Send
        + Sync,
>;
pub type Describe = Arc<dyn Fn(&str, &Value) -> String + Send + Sync>;
pub type Matcher = Arc<dyn Fn(&str, &Principal) -> bool + Send + Sync>;
pub type Link = Arc<dyn Fn(&str) -> String + Send + Sync>;

#[derive(Clone)]
pub struct ApprovalOptions {
    pub path: String,
    pub url: Option<Link>,
    pub require: Vec<String>,
    pub required: Option<Matcher>,
    pub ttl: Duration,
    pub pending_limit: i64,
    pub on_request: Option<Arc<dyn Fn(ApprovalRequest) + Send + Sync>>,
    pub on_event: Option<Audit>,
    pub describe: Option<Describe>,
    pub authenticate_approver: Option<Approver>,
    pub separate_requester: bool,
    pub allow_anonymous_decisions: bool,
    pub csrf_secret: Option<String>,
    pub channels: Vec<(String, Deliver)>,
}
impl Default for ApprovalOptions {
    fn default() -> Self {
        Self {
            path: "/approvals".into(),
            url: None,
            require: vec![],
            required: None,
            ttl: Duration::from_secs(300),
            pending_limit: 10,
            on_request: None,
            on_event: None,
            describe: None,
            authenticate_approver: None,
            separate_requester: false,
            allow_anonymous_decisions: false,
            csrf_secret: None,
            channels: vec![],
        }
    }
}
#[derive(Default)]
pub struct ApprovalCheck<'a> {
    pub revision: Option<&'a str>,
    pub independent: bool,
}

#[derive(Clone)]
pub struct ApprovalGate {
    store: SharedStore,
    opts: ApprovalOptions,
    secret: Vec<u8>,
    mounted: OnceLock<(String, Option<Audit>)>,
}
pub(crate) fn random_token(bytes: usize) -> StoreResult<String> {
    let mut data = vec![0_u8; bytes];
    getrandom::fill(&mut data)?;
    Ok(BASE64_URL_SAFE_NO_PAD.encode(data))
}
// Once a slot or decision is being committed, a disconnected HTTP client
// cannot be allowed to interrupt the compensating release or the audit event.
async fn shield<T: Send + 'static>(
    work: impl Future<Output = StoreResult<T>> + Send + 'static,
) -> StoreResult<T> {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.spawn(work).await?,
        Err(_) => work.await,
    }
}

fn valid_argument(v: &Value) -> bool {
    match v {
        Value::Number(n) => n
            .as_f64()
            .is_some_and(|x| x.abs() <= 9_007_199_254_740_991.0),
        Value::Array(items) => items.iter().all(valid_argument),
        Value::Object(map) => map.values().all(valid_argument),
        _ => true,
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

impl ApprovalGate {
    pub fn new(store: SharedStore, mut opts: ApprovalOptions) -> StoreResult<Self> {
        if !store.take_is_atomic()
            || opts.ttl.as_millis() < 1
            || opts.ttl.as_millis() > i64::MAX as u128 / 2
            || opts.pending_limit < 1
            || !regex::Regex::new(r"^(?:/[a-zA-Z0-9_-]+)+$")?.is_match(&opts.path)
        {
            return Err("approvals require atomic state, a safe path and positive limits".into());
        }
        let secret = match opts.csrf_secret.take() {
            Some(v) if v.is_empty() => return Err("empty CSRF secret".into()),
            Some(v) => v,
            None => random_token(32)?,
        };
        Ok(Self {
            opts,
            store,
            secret: secret.into_bytes(),
            mounted: OnceLock::new(),
        })
    }
    pub fn is_required(&self, tool: &str, p: &Principal) -> bool {
        self.opts
            .require
            .iter()
            .any(|key| key == "*" || key == tool)
            || self
                .opts
                .required
                .as_ref()
                .is_some_and(|matches| matches(tool, p))
    }
    pub fn url(&self, id: &str) -> String {
        if let Some(ref link) = self.opts.url {
            return link(id);
        }
        let base = self
            .mounted
            .get()
            .map(|m| m.0.as_str())
            .unwrap_or(&self.opts.path);
        format!("{base}/{id}")
    }
    fn emit(&self, row: &Value, agent: &str, ok: bool) {
        let event = json!({"type":"approval","ts":super::audit_time(),"tool":row["tool"],"approvalId":row["id"],"agent":agent,"ok":ok});
        for handler in [
            self.opts.on_event.as_ref(),
            self.mounted.get().and_then(|s| s.1.as_ref()),
        ]
        .into_iter()
        .flatten()
        {
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| handler(event.clone())));
        }
    }
    pub async fn get(&self, id: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .store
            .get(&format!("approval:{id}"))
            .await?
            .filter(|v| v["id"] == id && v["expiresAt"].as_i64().is_some_and(|n| n > now())))
    }
    // The ledger TTL follows its latest deadline. Each reservation still
    // expires independently and each release removes only its own ID.
    async fn slots(&self, principal: &str, id: &str, expires: Option<i64>) -> StoreResult<bool> {
        let key = format!("approval-pending:{principal}");
        for _ in 0..64 {
            let old = self.store.get(&key).await?;
            if old.is_none() && expires.is_none() {
                return Ok(true);
            }
            let at = now();
            let mut next = serde_json::Map::new();
            let legacy = old.as_ref().is_some_and(Value::is_number);
            if let Some(value) = &old {
                if legacy {
                    if value.as_i64().is_some_and(|n| n > 0) {
                        for binding in self.store.list("approval:").await? {
                            if let Some(other) = binding.strip_prefix("approval:")
                                && let Some(row) = self.get(other).await?
                                && row["status"] == "pending"
                                && row["principalId"] == principal
                            {
                                next.insert(other.into(), row["expiresAt"].clone());
                            }
                        }
                    }
                } else {
                    for (other, deadline) in
                        value.as_object().ok_or("invalid pending approval slots")?
                    {
                        if deadline
                            .as_i64()
                            .ok_or("invalid pending approval deadline")?
                            > at
                        {
                            next.insert(other.clone(), deadline.clone());
                        }
                    }
                }
            }
            let allowed = expires.is_none() || next.len() < self.opts.pending_limit as usize;
            match expires {
                Some(until) if allowed => {
                    next.insert(id.into(), until.into());
                }
                Some(_) if !legacy => return Ok(false),
                None => {
                    next.remove(id);
                }
                _ => {}
            }
            let latest = next
                .values()
                .filter_map(Value::as_i64)
                .max()
                .unwrap_or(at)
                .max(at + 1000);
            let ttl = Some(Duration::from_millis((latest - at) as u64));
            let won = match old {
                Some(previous) => {
                    self.store
                        .compare_and_set(&key, &previous, Value::Object(next), ttl)
                        .await?
                }
                None => self.store.add(&key, Value::Object(next), ttl).await?,
            };
            if won {
                return Ok(allowed);
            }
        }
        Err("could not update pending approval slots".into())
    }
    async fn release_slot(&self, principal: &str, id: &str) {
        for _ in 0..3 {
            if self.slots(principal, id, None).await.is_ok() {
                return;
            }
        }
        eprintln!(
            "AgentGate could not free a decided approval slot. Its original expiry still applies."
        );
    }
    async fn transition(
        &self,
        row: Value,
        next: Value,
        agent: String,
    ) -> StoreResult<Option<Value>> {
        let gate = self.clone();
        shield(async move {
            let id = str_field(&row, "id");
            let key = format!("approval:{id}");
            let committed = match gate
                .store
                .compare_and_set(&key, &row, next.clone(), None)
                .await
            {
                Ok(won) => won,
                Err(err) => {
                    if gate.store.get(&key).await?.as_ref() != Some(&next) {
                        return Err(err);
                    }
                    true
                }
            };
            if !committed {
                return Ok(None);
            }
            gate.emit(&row, &agent, next["status"] == "granted");
            if row["status"] == "pending" {
                gate.release_slot(str_field(&row, "principalId"), id).await;
            }
            Ok(Some(next))
        })
        .await
    }

    async fn finish(
        &self,
        id: &str,
        status: &str,
        approver: Option<&Principal>,
    ) -> StoreResult<Option<Value>> {
        let Some(row) = self.get(id).await?.filter(|v| v["status"] == "pending") else {
            return Ok(None);
        };
        let mut next = row.clone();
        next["status"] = status.into();
        next["decidedAt"] = now().into();
        if let Some(p) = approver {
            next["approverId"] = json!(p.id);
            next["approverName"] = json!(p.name);
            if let Some(tenant) = &p.tenant {
                next["approverTenant"] = json!(tenant)
            }
        }
        let agent = if status == "revoked" {
            "revoked"
        } else {
            approver
                .map(|p| p.id.as_str())
                .unwrap_or_else(|| str_field(&row, "principalName"))
        };
        let agent = agent.to_owned();
        self.transition(row, next, agent).await
    }
    pub async fn revoke(&self, id: &str) -> StoreResult<bool> {
        Ok(self.finish(id, "revoked", None).await?.is_some())
    }
    /// Trusted host API. Use an authenticated reviewer for HTTP decisions.
    pub async fn decide(
        &self,
        id: &str,
        decision: &str,
        approver: Option<&Principal>,
    ) -> StoreResult<Option<Value>> {
        let status = match decision {
            "approve" => "granted",
            "deny" => "denied",
            _ => return Err("invalid decision".into()),
        };
        self.finish(id, status, approver).await
    }
    fn pending(&self, id: &str) -> Value {
        json!({"kind":"pending","id":id,"url":self.url(id)})
    }

    /// Atomically consume a grant, reuse a pending review, or request a new decision.
    pub async fn check(
        &self,
        p: &Principal,
        tool: &str,
        args: &Value,
        options: ApprovalCheck<'_>,
    ) -> StoreResult<Value> {
        if !valid_argument(args) {
            return Err("approval arguments require safe JSON integers".into());
        }
        let hash = hash_arguments(args);
        let index = format!("approval-match:{}:{tool}:{hash}", p.id);
        let ttl = Some(self.opts.ttl);
        for _ in 0..12 {
            let previous = self.store.get(&index).await?;
            if let Some(old) = previous
                .as_ref()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                && let Some(row) = self.get(old).await?
            {
                if row["principalId"] != p.id || row["tool"] != tool || row["argsHash"] != hash {
                    return Err("approval binding mismatch".into());
                }
                let key = format!("approval:{old}");
                let status = str_field(&row, "status");
                if row["revision"].as_str() != options.revision
                    || row["tenant"].as_str() != p.tenant.as_deref()
                {
                    if matches!(status, "pending" | "granted") {
                        let mut next = row.clone();
                        next["status"] = "superseded".into();
                        if self.transition(row, next, p.name.clone()).await?.is_none() {
                            continue;
                        }
                    }
                } else {
                    match status {
                        "pending" => return Ok(self.pending(old)),
                        "granted" => {
                            let Some(grant) = self.store.take(&key).await?.filter(|r| {
                                r["status"] == "granted"
                                    && r["expiresAt"].as_i64().is_some_and(|t| t > now())
                            }) else {
                                continue;
                            };
                            if !options.independent
                                || grant["approverId"]
                                    .as_str()
                                    .is_some_and(|v| !v.is_empty() && v != p.id)
                            {
                                return Ok(json!({"kind":"approved"}));
                            }
                            self.emit(&row, &p.name, false)
                        }
                        "denied" => {
                            if self
                                .store
                                .compare_and_set(&index, &json!(old), "".into(), None)
                                .await?
                            {
                                return Ok(json!({"kind":"denied","id":old}));
                            }
                            continue;
                        }
                        _ => (),
                    }
                }
            }
            let id = random_token(18)?;
            let at = now();
            let expires = at + self.opts.ttl.as_millis() as i64;
            let mut fresh = json!({"id":id,"tool":tool,"principalId":p.id,"principalName":p.name,"argsHash":hash,"args":args,
     "status":"pending","createdAt":at,"expiresAt":expires});
            if let Some(t) = &p.tenant {
                fresh["tenant"] = json!(t)
            }
            if let Some(r) = options.revision {
                fresh["revision"] = r.into()
            }
            if let Some(ref describe) = self.opts.describe {
                fresh["terms"] = describe(tool, args).into()
            }
            let gate = self.clone();
            let binding = index.clone();
            let caller = p.clone();
            let next_id = id.clone();
            let saved = shield(async move {
                let id = next_id;
                let p = caller;
                match gate.slots(&p.id, &id, Some(expires)).await {
                    Err(e) => {
                        gate.release_slot(&p.id, &id).await;
                        return Err(e);
                    }
                    Ok(false) => {
                        if gate.store.get(&binding).await? != previous {
                            return Ok(false);
                        }
                        return Err("too many pending approvals".into());
                    }
                    Ok(true) => (),
                }
                let key = format!("approval:{id}");
                let result = async {
                    gate.store.set(&key, fresh.clone(), ttl).await?;
                    match previous {
                        Some(old) => {
                            gate.store
                                .compare_and_set(&binding, &old, json!(id), ttl)
                                .await
                        }
                        None => gate.store.add(&binding, json!(id), ttl).await,
                    }
                }
                .await;
                // If a store lost its reply, never remove an already-bound
                // review. Otherwise compensate both writes independently.
                let committed = match result {
                    Ok(won) => won,
                    Err(_) => gate
                        .store
                        .get(&binding)
                        .await
                        .is_ok_and(|v| v.as_ref() == Some(&json!(id))),
                };
                if !committed {
                    let cleanup = gate.store.delete(&key).await;
                    gate.release_slot(&p.id, &id).await;
                    result?;
                    cleanup?;
                    return Ok(false);
                }
                if let Some(ref handler) = gate.opts.on_request {
                    let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        handler(ApprovalRequest {
                            id: id.clone(),
                            url: gate.url(&id),
                            tool: str_field(&fresh, "tool").to_owned(),
                            principal: p,
                            arguments: fresh["args"].take(),
                            expires_at: Some(expires),
                        })
                    }));
                }
                Ok(true)
            })
            .await?;
            if !saved {
                continue;
            }
            return Ok(self.pending(&id));
        }
        Err("could not create an approval request".into())
    }

    fn form_token(&self, row: &Value, approver: &str) -> String {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.secret).expect("HMAC accepts keys of any size");
        mac.update(
            format!(
                "{}:{}:{}:{}",
                str_field(row, "id"),
                str_field(row, "status"),
                str_field(row, "argsHash"),
                approver
            )
            .as_bytes(),
        );
        BASE64_URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    }
    async fn page(&self, g: &AgentGateway, r: Arc<HttpRequest>) -> StoreResult<Response> {
        let missing = || json_response(404, json!({"error":"not_found"}));
        let prefix = g.path(&format!("{}/", self.opts.path));
        let Some(id) = r
            .uri
            .path()
            .trim_end_matches('/')
            .strip_prefix(&prefix)
            .filter(|v| {
                v.len() <= 128
                    && !v.is_empty()
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            })
        else {
            return Ok(missing());
        };
        let Some(row) = self.get(id).await? else {
            return Ok(missing());
        };
        let mut who = None;
        let mut csrf = None;
        if let Some(ref verify) = self.opts.authenticate_approver {
            let Some(approver) = verify(r.clone(), row.clone())
                .await?
                .filter(|p| !p.id.is_empty() && !p.anonymous)
            else {
                return Ok(html(401, "Sign in to decide this request."));
            };
            if !approver.scopes.iter().any(|s| s == "approvals:admin") {
                if let Some(t) = row["tenant"].as_str().filter(|s| !s.is_empty())
                    && approver.tenant.as_deref() != Some(t)
                {
                    return Ok(missing());
                }
                if self.opts.separate_requester && row["principalId"] == approver.id {
                    return Ok(html(403, "The requester cannot approve their own request."));
                }
            }
            csrf = Some(self.form_token(&row, &approver.id));
            who = Some(approver);
        } else if r.method == Method::POST && !self.opts.allow_anonymous_decisions {
            return Ok(html(
                401,
                "Approval decisions need an authenticated approver.",
            ));
        }
        if r.method == Method::GET {
            return Ok(html(200, &render(&row, csrf.as_deref())));
        }
        if r.headers
            .get_all("origin")
            .iter()
            .any(|v| v.as_bytes() != g.opts.url.as_bytes())
            || r.headers
                .get_all("sec-fetch-site")
                .iter()
                .any(|v| !matches!(v.as_bytes(), b"same-origin" | b"none"))
        {
            return Ok(html(403, "Decisions must originate on this site."));
        }
        let field = |name: &str| {
            url::form_urlencoded::parse(&r.body)
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.into_owned())
                .unwrap_or_default()
        };
        if let Some(token) = csrf
            && !bool::from(token.as_bytes().ct_eq(field("csrf").as_bytes()))
        {
            return Ok(html(
                403,
                "This form is stale or did not come from the approval page.",
            ));
        }
        let decision = field("decision");
        if !matches!(decision.as_str(), "approve" | "deny") {
            return Ok(json_response(400, json!({"error":"invalid_decision"})));
        }
        if let Some(next) = self.decide(id, &decision, who.as_ref()).await? {
            return Ok(html(200, &render(&next, None)));
        }
        Ok(self
            .get(id)
            .await?
            .map(|current| html(409, &render(&current, None)))
            .unwrap_or_else(missing))
    }
}

fn html(status: u16, body: &str) -> Response {
    let mut res = text(
        status,
        "text/html",
        format!(
            r#"<!doctype html><html lang="en"><head><meta charset="utf-8">
 <meta name="viewport" content="width=device-width,initial-scale=1"><title>Approval</title>
 <style>body{{font:16px/1.5 system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem}}
 pre{{overflow:auto;background:#f6f8fa;padding:1rem}}button{{font:inherit;padding:.5rem 1rem;margin-right:1rem}}
 button:first-of-type{{background:#1a7f37;color:white}}</style></head><body>{body}</body></html>"#
        ),
    );
    set(res.headers_mut(), "cache-control", "no-store");
    set(res.headers_mut(), "referrer-policy", "no-referrer");
    set(
        res.headers_mut(),
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    res
}
fn render(row: &Value, csrf: Option<&str>) -> String {
    fn esc(s: &str) -> String {
        use std::fmt::Write;
        let mut visible = String::with_capacity(s.len());
        for ch in s.chars() {
            match ch {
                '\u{00ad}'
                | '\u{061c}'
                | '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}'
                | '\u{feff}' => write!(visible, "\\u{:04x}", ch as u32).unwrap(),
                _ => visible.push(ch),
            }
        }
        super::discovery::esc(&visible)
    }
    let val = |key: &str| esc(str_field(row, key));
    let tag = val("status");
    let mut html = format!(
        "<h1>Approval {tag}</h1><p><strong>{}</strong> wants to run as <code>{}</code>.</p>",
        val("tool"),
        val("principalName")
    );
    if let Some(terms) = row["terms"].as_str() {
        html += &format!("<p><strong>What this does</strong> {}</p>", esc(terms));
    }
    let evidence = serde_json::to_string_pretty(&row["args"]).unwrap_or_default();
    html += &format!("<h2>Arguments</h2><pre>{}</pre>", esc(&evidence));
    match tag.as_str() {
        "pending" => {
            let hidden = csrf
                .map(|v| format!(r#"<input type="hidden" name="csrf" value="{}">"#, esc(v)))
                .unwrap_or_default();
            let until = row["expiresAt"]
                .as_i64()
                .and_then(chrono::DateTime::from_timestamp_millis)
                .map(|t| t.to_rfc3339())
                .unwrap_or_default();
            html += &format!(
                r#"<form method="post">{hidden}<button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form><p>Expires {until}</p>"#
            );
        }
        "superseded" => html += "<p>These terms changed. Review the newer request.</p>",
        _ => {
            let by = row["approverName"]
                .as_str()
                .map(|v| format!(" by {}", esc(v)))
                .unwrap_or_default();
            html += &format!("<p>This request was {tag}{by}. You can close this page.</p>");
        }
    }
    html
}
fn failure(s: &str) -> Value {
    json!({"isError":true,"content":[{"type":"text","text":s}]})
}

#[async_trait]
impl ApprovalService for ApprovalGate {
    fn governance_settings(&self) -> Option<governance::ApprovalSettings> {
        Some(governance::ApprovalSettings {
            required: self.opts.require.clone(),
            dynamic: self.opts.required.is_some(),
            ttl_ms: self.opts.ttl.as_millis() as u64,
            authenticate_approver: self.opts.authenticate_approver.is_some(),
            separate_requester: self.opts.separate_requester,
            allow_anonymous_decisions: self.opts.allow_anonymous_decisions,
        })
    }
    fn mount(self: Arc<Self>, g: &mut AgentGateway) -> GatewayResult<()> {
        self.mounted
            .set((g.absolute(&self.opts.path), g.opts.on_event.clone()))
            .map_err(|_| GatewayError::internal("approvals already mounted"))?;
        for method in [Method::GET, Method::POST] {
            let service = self.clone();
            g.route(
                method,
                &format!("{}/*", self.opts.path),
                false,
                move |g, r, _| {
                    let service = service.clone();
                    async move {
                        service
                            .page(&g, r)
                            .await
                            .unwrap_or_else(|_| html(500, "Internal error"))
                    }
                },
            )?;
        }
        Ok(())
    }
    async fn authorize(
        &self,
        call: &Call,
        descriptor: &Value,
        args: &Value,
        params: &Value,
        modern: bool,
    ) -> GatewayResult<Option<Value>> {
        let p = &call.principal;
        let name = str_field(descriptor, "name");
        if descriptor["requiresApproval"] != true && !self.is_required(name, p) {
            return Ok(None);
        }
        let store_error = |_| GatewayError::internal("approval storage unavailable");
        if modern && let Some(token) = params.get("requestState") {
            let pinned = match token.as_str().filter(|s| !s.is_empty()) {
                Some(s) => self
                    .store
                    .take(&format!("mcp:mrtr:{s}"))
                    .await
                    .map_err(store_error)?,
                None => None,
            };
            let Some(row) = pinned else {
                return Ok(Some(
                    json!({"error":{"code":-32602,"message":"Unknown, expired or already-used requestState: retry the original call"}}),
                ));
            };
            if row["principal"] != p.id
                || row["tool"] != name
                || serde_json::from_str::<Value>(str_field(&row, "args"))
                    .ok()
                    .is_none_or(|v| hash_arguments(&v) != hash_arguments(args))
            {
                return Ok(Some(
                    json!({"error":{"code":-32602,"message":"requestState does not match this principal, tool and arguments"}}),
                ));
            }
        }
        if modern
            && matches!(
                params["inputResponses"]["approval"]["action"].as_str(),
                Some("decline" | "cancel")
            )
        {
            return Ok(Some(failure(
                "Approval declined: the call was not executed.",
            )));
        }
        let Ok(outcome) = self.check(p, name, args, ApprovalCheck::default()).await else {
            return Ok(Some(failure(
                "Approval service unavailable; the call was not executed. Try again later.",
            )));
        };
        if outcome["kind"] == "approved" {
            return Ok(None);
        }
        let id = str_field(&outcome, "id");
        let url = self.url(id);
        let mut notice =
            json!({"tool":name,"url":url,"id":id,"status":outcome["kind"],"channel":"link"});
        if outcome["kind"] == "denied" {
            let mut r = failure("Approval denied: a human rejected this call.");
            r["structuredContent"] = json!({"approval":notice});
            return Ok(Some(r));
        }
        if modern && call.capabilities["elicitation"].is_object() {
            let token = uuid();
            let encoded = args.to_string();
            self.store
                .set(
                    &format!("mcp:mrtr:{token}"),
                    json!({"principal":p.id,"tool":name,"args":encoded,"approvalId":id}),
                    Some(Duration::from_secs(600)),
                )
                .await
                .map_err(store_error)?;
            let schema = json!({"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny"],"title":"Decision"}},"required":["decision"]});
            let message = format!(
                "Approve {name}? It will run with your permissions. The human must decide at {url} - answering here alone does not authorize it. Arguments: {}",
                encoded.chars().take(300).collect::<String>()
            );
            let elicit = json!({"method":"elicitation/create","params":{"mode":"form","message":message,"requestedSchema":schema}});
            return Ok(Some(
                json!({"resultType":"input_required","inputRequests":{"approval":elicit},"requestState":token}),
            ));
        }
        let mut result = failure(&format!(
            "Approval required: open {url} and approve, then retry this call."
        ));
        for (channel, deliver) in &self.opts.channels {
            let req = ApprovalRequest {
                id: id.to_owned(),
                url: url.clone(),
                tool: name.into(),
                arguments: args.clone(),
                principal: p.clone(),
                expires_at: None,
            };
            if let Ok(Ok(Some(delivered))) = AssertUnwindSafe(async { deliver(req).await })
                .catch_unwind()
                .await
                && delivered.is_object()
            {
                result = delivered;
                notice["channel"] = json!(channel);
                break;
            }
        }
        if descriptor["outputSchema"].is_object() {
            result["isError"] = true.into()
        }
        if !result["structuredContent"].is_object() {
            result["structuredContent"] = json!({})
        }
        result["structuredContent"]["approval"] = notice;
        Ok(Some(result))
    }
}
