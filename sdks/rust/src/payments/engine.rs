use super::{
    BudgetExceededError, Hold, Money, SpendBudget, assert_money,
    budget::{now_ms, stamp},
    terms_fingerprint,
};
use crate::{
    gateway::{
        Principal,
        approval::{ApprovalCheck, ApprovalGate},
    },
    operations::{BeginOperationInput, OperationError, OperationJournal, hash_arguments},
    policy::{PolicyEffect, ToolPolicy},
    state::{SharedStore, StoreResult},
};
use async_trait::async_trait;
use futures_util::FutureExt;
use std::panic::AssertUnwindSafe;
use tokio::time::{sleep, timeout};

// Retry only idempotent evidence writes. A processor call is never retried here.
async fn persist<F, Fut, T>(mut write: F) -> StoreResult<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = StoreResult<T>>,
{
    for attempt in 0..5 {
        match write().await {
            Ok(v) => return Ok(v),
            Err(_) => sleep(Duration::from_millis(20 << attempt)).await,
        }
    }
    write().await
}
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Debug, Clone, serde::Serialize)]
pub struct AdapterCapabilities {
    pub name: String,
    pub versions: Vec<String>,
    pub operations: Vec<String>,
    pub simulated: bool,
}
/// Host connector. Only processor references enter the agent-facing surfaces.
#[async_trait]
pub trait PaymentMethod: Send + Sync {
    fn capabilities(&self) -> AdapterCapabilities;
    fn handler_id(&self) -> &str;
    fn idempotent(&self) -> bool;
    async fn dispatch(&self, request: Value) -> StoreResult<Value>;
    async fn status(&self, key: &str, reference: Option<&str>) -> StoreResult<Value>;
}
#[async_trait]
pub trait ReceiptStore: Send + Sync {
    async fn save(&self, receipt: &Value) -> StoreResult<()>;
    async fn get(&self, id: &str) -> StoreResult<Option<Value>>;
}
#[async_trait]
pub trait ConsentVerifier: Send + Sync {
    fn merchant_id(&self) -> &str;
    async fn verify_pair(
        &self,
        mandates: &Value,
        total: &Money,
        items: &Value,
    ) -> StoreResult<Value>;
}
#[derive(Default)]
struct SandboxState {
    behaviors: VecDeque<String>,
    ledger: HashMap<String, Value>,
    calls: Vec<Value>,
}
/// Concurrent simulator. No payment provider or outside account is connected.
pub struct SandboxMethod {
    pub allow_in_production: bool,
    pub handler_id: String,
    state: Mutex<SandboxState>,
}
impl Default for SandboxMethod {
    fn default() -> Self {
        Self::new(vec![])
    }
}
impl SandboxMethod {
    pub fn new(behaviors: Vec<String>) -> Self {
        Self {
            allow_in_production: false,
            handler_id: "sandbox-handler".into(),
            state: Mutex::new(SandboxState {
                behaviors: behaviors.into(),
                ..Default::default()
            }),
        }
    }
    fn blocked(&self) -> bool {
        !self.allow_in_production && !super::sandbox_enabled()
    }
    pub fn captures(&self) -> usize {
        self.state.lock().expect("sandbox state").ledger.len()
    }
    pub fn dispatches(&self) -> Vec<Value> {
        self.state.lock().expect("sandbox state").calls.clone()
    }
}
#[async_trait]
impl PaymentMethod for SandboxMethod {
    fn capabilities(&self) -> AdapterCapabilities {
        AdapterCapabilities {
            name: "sandbox".into(),
            versions: vec!["1".into()],
            operations: vec!["dispatch".into(), "status".into()],
            simulated: true,
        }
    }
    fn handler_id(&self) -> &str {
        &self.handler_id
    }
    fn idempotent(&self) -> bool {
        true
    }
    async fn dispatch(&self, input: Value) -> StoreResult<Value> {
        if self.blocked() {
            return Ok(
                json!({"ok":false,"definitive":true,"reason":"SandboxMethod is simulated and requires explicit opt-in"}),
            );
        }
        let key = field(&input, "idempotencyKey");
        let mut state = self.state.lock().map_err(|_| "sandbox state unavailable")?;
        state
            .calls
            .push(json!({"idempotencyKey":key,"amount":input["amount"]}));
        if let Some(entry) = state.ledger.get(key) {
            return Ok(
                json!({"ok":true,"providerReference":entry["providerReference"],"status":entry["state"]}),
            );
        }
        let mode = state.behaviors.pop_front().unwrap_or_default();
        match mode.as_str() {
            "fail-before" => {
                return Ok(
                    json!({"ok":false,"definitive":true,"reason":"sandbox: declined before processing"}),
                );
            }
            "fail-ambiguous" => {
                return Ok(
                    json!({"ok":false,"definitive":false,"reason":"sandbox: connection lost, outcome unknown"}),
                );
            }
            _ => (),
        }
        let reference = format!("sbx_{}", state.ledger.len() + 1);
        state.ledger.insert(key.into(),json!({"state":"captured","amount":input["amount"],"providerReference":reference,"operationId":input["operationId"],"payee":input["payee"]}));
        if mode == "commit-then-drop" {
            return Err("sandbox: response dropped after commit".into());
        }
        Ok(json!({"ok":true,"providerReference":reference,"status":"captured"}))
    }
    async fn status(&self, key: &str, _: Option<&str>) -> StoreResult<Value> {
        let state = self.state.lock().map_err(|_| "sandbox state unavailable")?;
        if !self.blocked()
            && let Some(row) = state.ledger.get(key)
        {
            return Ok(json!({"state":row["state"],"amount":row["amount"]}));
        }
        Ok(json!({"state":"unknown","detail":"no record for that idempotency key"}))
    }
}
pub(super) fn field<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn uncertain(id: &str, note: &str) -> Value {
    json!({"result":"needs-reconcile","operationId":id,"note":note})
}
fn declined(note: &str) -> Value {
    json!({"result":"declined","note":note})
}
fn failed(note: &str) -> Value {
    json!({"result":"failed","note":note,"definitive":true})
}
fn unknown(note: &str) -> Value {
    json!({"result":"still-unknown","note":note})
}
fn terms(id: &str) -> String {
    format!("payments:engine:terms:{id}")
}
fn outcome(id: &str) -> String {
    format!("payments:engine:outcome:{id}")
}
fn hold(row: &Value) -> String {
    format!("{}:{}", field(row, "id"), row["attempt"])
}
fn legacy_key(id: &str) -> &str {
    id.strip_prefix("pay:").unwrap_or(id)
}
pub(super) fn component(key: &str) -> String {
    use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
    const SET: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(key, SET).to_string()
}

// Only an undispatched claim may return to pending. The claim owns the
// resources that must be released before another worker reuses the hold ID.
enum Recovery {
    Requeue {
        consents: Option<(SharedStore, Vec<String>)>,
        held: Option<Arc<SpendBudget>>,
    },
    MarkUnknown,
    Finished,
}

impl Recovery {
    async fn run(&mut self, journal: &OperationJournal, snapshot: &Value) -> StoreResult<()> {
        let dispatched = match self {
            Self::Finished => return Ok(()),
            Self::MarkUnknown => true,
            Self::Requeue { consents, held } => {
                if let Some((store, keys)) = consents {
                    persist(|| release_markers(store, snapshot, keys)).await?;
                    *consents = None;
                }
                if let Some(budget) = held {
                    persist(|| close_reservation(budget, snapshot, "released")).await?;
                    *held = None;
                }
                false
            }
        };
        persist(|| journal.interrupt_payment(snapshot, dispatched)).await?;
        *self = Self::Finished;
        Ok(())
    }
}

struct PaymentClaim {
    journal: OperationJournal,
    snapshot: Value,
    recovery: Recovery,
}

impl PaymentClaim {
    async fn acquire(journal: &OperationJournal, id: &str) -> StoreResult<Self> {
        let journal = journal.clone();
        let id = id.to_owned();
        let acquire = async move {
            let snapshot = journal.start(&id).await?;
            Ok(Self {
                journal,
                snapshot,
                recovery: Recovery::Requeue {
                    consents: None,
                    held: None,
                },
            })
        };
        // Shield the claiming CAS itself. A cancelled waiter drops the
        // returned guard even if the DB committed just before cancellation.
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => handle.spawn(acquire).await?,
            Err(_) => acquire.await,
        }
    }

    async fn finish(&mut self, status: &str, detail: Option<&str>) -> StoreResult<()> {
        persist(|| self.journal.finish_payment(&self.snapshot, status, detail)).await?;
        self.recovery = Recovery::Finished;
        Ok(())
    }

    async fn recover(&mut self) -> StoreResult<()> {
        self.recovery.run(&self.journal, &self.snapshot).await
    }
}

impl Drop for PaymentClaim {
    fn drop(&mut self) {
        if !matches!(self.recovery, Recovery::Finished)
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let journal = self.journal.clone();
            let snapshot = self.snapshot.take();
            let mut recovery = std::mem::replace(&mut self.recovery, Recovery::Finished);
            handle.spawn(async move {
                let _ = recovery.run(&journal, &snapshot).await;
            });
        }
    }
}

async fn close_reservation(budget: &SpendBudget, row: &Value, status: &str) -> StoreResult<()> {
    if let Err(e) = budget.reconcile(&hold(row), status).await
        && !matches!(
            e.to_string().as_str(),
            "reservation missing" | "reservation already closed"
        )
    {
        return Err(e);
    }
    Ok(())
}

async fn release_markers(store: &SharedStore, row: &Value, keys: &[String]) -> StoreResult<()> {
    let id = field(row, "id");
    let attempt = row["attempt"].as_u64().ok_or("missing payment attempt")?;
    for key in keys {
        if let Some(current) = store.get(key).await?
            && current["operationId"] == id
            && current["attempt"] == attempt
        {
            // Claims have no expiry. Preserve that property on reuse,
            // and fence a stale release with the full original marker.
            let released = json!({"status":"released","owner":uuid::Uuid::new_v4().to_string()});
            persist(|| store.compare_and_set(key, &current, released.clone(), None)).await?;
        }
    }
    Ok(())
}

/// Shared engine for scoped host-priced operations. Never re-dispatch an uncertain result.
#[derive(Clone)]
pub struct PaymentsEngine {
    pub store: SharedStore,
    pub journal: OperationJournal,
    pub methods: Vec<Arc<dyn PaymentMethod>>,
    pub receipts: Option<Arc<dyn ReceiptStore>>,
    pub approvals: Option<Arc<ApprovalGate>>,
    pub policy: Option<Arc<ToolPolicy>>,
    pub budget: Option<Arc<SpendBudget>>,
    pub ap2: Option<Arc<dyn ConsentVerifier>>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}
impl PaymentsEngine {
    pub fn new(store: SharedStore, methods: Vec<Arc<dyn PaymentMethod>>) -> Self {
        Self {
            journal: OperationJournal::new(store.clone()),
            store,
            methods,
            receipts: None,
            approvals: None,
            policy: None,
            budget: None,
            ap2: None,
            now: Arc::new(now_ms),
        }
    }
    pub fn method(&self, name: Option<&str>) -> StoreResult<&Arc<dyn PaymentMethod>> {
        let Some(default) = self.methods.first() else {
            return Err("No payment method is configured on this host".into());
        };
        let Some(name) = name.filter(|s| !s.is_empty()) else {
            return Ok(default);
        };
        self.methods
            .iter()
            .find(|m| m.capabilities().name == name)
            .ok_or_else(|| {
                format!(
                    "Unsupported payment method '{name}' (configured: {})",
                    self.methods
                        .iter()
                        .map(|m| m.capabilities().name)
                        .collect::<Vec<_>>()
                        .join(", ")
                )
                .into()
            })
    }
    pub fn fingerprint(input: &Value) -> StoreResult<String> {
        let mut t = input.clone();
        t["currency"] = input["total"]["format"]["code"].clone();
        t.as_object_mut()
            .ok_or("expected payment input")?
            .remove("metadata");
        terms_fingerprint(&t)
    }
    async fn load(&self, key: &str) -> StoreResult<Value> {
        Ok(self.store.get(key).await?.unwrap_or_default())
    }
    async fn save(&self, r: &Value, key: &str, name: Option<&str>) -> StoreResult<()> {
        self.store
            .set(
                &outcome(field(r, "operationId")),
                json!({"receipt":r,"providerKey":key,"method":name}),
                None,
            )
            .await
    }
    /// Trusted host lookup. Check ownership and remove principalId before any disclosure.
    pub async fn receipt(&self, id: &str) -> StoreResult<Option<Value>> {
        // Reconciliation can supersede a prior captured receipt (e.g. a
        // refund). Prefer the durable gateway record over a lagging mirror.
        if let Some(r) = self.load(&outcome(id)).await?.get("receipt").cloned() {
            return Ok(Some(r));
        }
        match &self.receipts {
            Some(host) => host.get(id).await,
            None => Ok(None),
        }
    }
    async fn resolve(&self, p: &Principal, raw: &str) -> StoreResult<(String, String, bool)> {
        let tenant = self.ap2.as_ref().map(|a| a.merchant_id());
        let scope = hash_arguments(&json!(["agentgate.payments.v2", p.id, tenant]));
        let id = format!("pay2:{}:{}", &scope[..16], component(raw));
        let old = format!("pay:{raw}");
        if let Some(row) = self.journal.get(&old, None).await?
            && row["principalId"] == p.id
        {
            return Ok((
                old,
                raw.into(),
                self.journal.get(&id, None).await?.is_some(),
            ));
        }
        Ok((id.clone(), id, false))
    }
    /// Inspect this caller's own attempt after an ACP transport error. Never
    /// clear a checkout if two scoped and legacy rows could both be active.
    pub(super) async fn attempt(&self, p: &Principal, raw: &str) -> StoreResult<Option<Value>> {
        let (id, _, ambiguous) = self.resolve(p, raw).await?;
        if ambiguous {
            return Err("ambiguous payment records".into());
        }
        let row = self.journal.get(&id, None).await?;
        if row.as_ref().is_some_and(|v| v["principalId"] != p.id) {
            return Err("unexpected payment owner".into());
        }
        Ok(row)
    }
    fn evidence(
        &self,
        row: &Value,
        proof: &Value,
        merchant: &str,
        amount: &Value,
        reference: Option<&str>,
    ) -> StoreResult<Value> {
        let total = assert_money(proof.get("amount").unwrap_or(amount), false, None)?;
        let mut r = json!({"operationId":row["id"],"principalId":row["principalId"],"status":proof["state"],"payee":merchant,"total":total,
 "at":stamp((self.now)())?,"supportReference":row["id"],"nextAction":"Reconciled from provider evidence."});
        if let Some(v) = reference {
            r["providerReference"] = v.into()
        }
        Ok(r)
    }
    async fn recover(
        &self,
        row: &Value,
        payee: &str,
        amount: &Value,
        method: Option<&str>,
    ) -> StoreResult<Option<Value>> {
        let id = field(row, "id");
        let stored = self.load(&terms(id)).await?;
        let prior = self.load(&outcome(id)).await?;
        let key = prior["providerKey"]
            .as_str()
            .or(stored["providerKey"].as_str())
            .unwrap_or_else(|| legacy_key(id));
        let name = prior["method"]
            .as_str()
            .or(stored["method"].as_str())
            .or(method);
        let reference = stored["providerReference"]
            .as_str()
            .or(prior["receipt"]["providerReference"].as_str())
            .or(row["resultRef"].as_str());
        let proof = self.method(name)?.status(key, reference).await?;
        if !matches!(
            field(&proof, "state"),
            "captured" | "authorized" | "refunded" | "failed"
        ) {
            return Ok(None);
        }
        let receipt = self.evidence(
            row,
            &proof,
            stored["merchant"].as_str().unwrap_or(payee),
            stored.get("total").unwrap_or(amount),
            reference,
        )?;
        self.save(&receipt, key, name).await?;
        Ok(Some(receipt))
    }
    async fn replay(&self, row: &Value, input: &Value) -> StoreResult<Value> {
        let id = field(row, "id");
        match field(row, "status") {
            "running" => return Ok(uncertain(id, "Another worker is processing this payment")),
            "cancelled" => return Ok(declined("This payment was cancelled")),
            "unknown" => {
                return Ok(uncertain(
                    id,
                    "A previous attempt has an unknown outcome; reconcile against the provider before paying again",
                ));
            }
            "failed" | "reconciled"
                if row["status"] == "failed" || row["reconciledAs"] == "failed" =>
            {
                let reason = if row["status"] == "failed" {
                    "This payment already failed definitively"
                } else {
                    "This payment failed definitively at the provider (reconciled)"
                };
                let detail = row["error"]
                    .as_str()
                    .map(|s| format!(": {s}"))
                    .unwrap_or_default();
                return Ok(failed(&format!(
                    "{reason}{detail}. Start a new operation with a new idempotency key."
                )));
            }
            "succeeded" => (),
            "reconciled" if row["reconciledAs"] == "succeeded" => (),
            _ => {
                return Ok(uncertain(
                    id,
                    "This payment was reconciled without a definite outcome; check the provider before paying again",
                ));
            }
        }
        let receipt = match self.receipt(id).await? {
            Some(r) => r,
            None => self
                .recover(
                    row,
                    field(input, "merchant"),
                    &input["total"],
                    input["method"].as_str(),
                )
                .await
                .ok()
                .flatten()
                .unwrap_or_default(),
        };
        if receipt.is_null() || receipt["status"] == "unknown" {
            return Ok(uncertain(
                id,
                "This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again",
            ));
        }
        if receipt["status"] == "failed" {
            return Ok(failed(
                "The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key.",
            ));
        }
        Ok(json!({"result":"already-paid","receipt":receipt}))
    }
    async fn settle(&self, row: &Value, total: &Money) -> StoreResult<()> {
        if let Some(budget) = &self.budget {
            let hold = Hold {
                id: hold(row),
                principal_id: field(row, "principalId").to_owned(),
                operation_id: field(row, "id").to_owned(),
                amount: total.clone(),
                ttl_seconds: None,
            };
            persist(|| budget.settle_known(&hold)).await?;
        }
        Ok(())
    }
    async fn close(&self, row: &Value, status: &str) -> StoreResult<()> {
        if let Some(budget) = &self.budget {
            close_reservation(budget, row, status).await?;
        }
        Ok(())
    }
    fn consent_keys(proof: &Value) -> StoreResult<Vec<String>> {
        let mut keys = std::collections::BTreeSet::new();
        if let Some(hashes) = proof.get("openClaimHashes") {
            for value in hashes.as_array().ok_or("invalid mandate claims")? {
                let hash = value
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid open mandate claim")?;
                keys.insert(format!("payments:ap2:open:{hash}"));
            }
        }
        let checkout = field(proof, "checkoutHash");
        if !checkout.is_empty() {
            keys.insert(format!("payments:ap2:consent:{checkout}"));
        }
        Ok(keys.into_iter().collect())
    }
    async fn claim_consents(&self, row: &Value, proof: &Value) -> StoreResult<bool> {
        let id = field(row, "id");
        let attempt = row["attempt"].as_u64().ok_or("missing payment attempt")?;
        let owned = |v: &Value| v["operationId"] == id && v["attempt"] == attempt;
        for key in Self::consent_keys(proof)? {
            let marker = json!({"operationId":id,"attempt":attempt,"at":(self.now)()});
            let won = match self.store.get(&key).await? {
                None => self.store.add(&key, marker, None).await?,
                Some(v) if owned(&v) => true,
                Some(v) if v["status"] == "released" => {
                    self.store.compare_and_set(&key, &v, marker, None).await?
                }
                _ => false,
            };
            if !won && !owned(&self.load(&key).await?) {
                self.release_consents(row, proof).await?;
                return Ok(false);
            }
        }
        Ok(true)
    }
    async fn release_consents(&self, row: &Value, proof: &Value) -> StoreResult<()> {
        release_markers(&self.store, row, &Self::consent_keys(proof)?).await
    }
    /// Dispatch only after merchant pricing and scope checks. Unknown outcomes are never retried here.
    pub async fn pay(&self, p: &Principal, input: &Value) -> StoreResult<Value> {
        let raw = field(input, "idempotencyKey");
        if raw.chars().count() > 255 {
            return Err("idempotencyKey cannot exceed 255 characters".into());
        }
        if raw.trim().is_empty() {
            return Err("A payment needs a stable idempotency key".into());
        }
        let total = assert_money(&input["total"], false, None)?;
        let fingerprint = Self::fingerprint(input)?;
        let tool = field(input, "tool");
        let (ident, key, ambiguous) = self.resolve(p, raw).await?;
        let id = &ident;
        if ambiguous {
            return Ok(uncertain(
                id,
                "Both a legacy and a scoped record exist for this key and owner. Reconcile before paying again.",
            ));
        }
        let args = json!({"action":input["action"],"merchant":input["merchant"],"total":total.to_terms(),"fingerprint":fingerprint});
        if let Some(existing) = self.journal.get(id, None).await? {
            if existing["principalId"] != p.id
                || existing["tool"] != tool
                || existing["argsHash"] != hash_arguments(&args)
            {
                return Ok(declined(&format!(
                    "Idempotency key '{raw}' was already used with different terms"
                )));
            }
            // Looking up a previously attempted payment requires the original
            // owner and terms. Expired authority cannot authorize new work.
            if existing["status"] != "pending" {
                return self.replay(&existing, input).await;
            }
        }
        let decision = self.policy.as_ref().map(|policy| policy.decide(tool, p));
        if let Some(d) = &decision {
            if d.effect == PolicyEffect::Deny {
                return Ok(declined(&format!(
                    "Policy {}: no payment was attempted",
                    d.reason
                )));
            }
            if d.effect == PolicyEffect::Ask && self.approvals.is_none() {
                return Ok(declined(&format!(
                    "Policy {}: a human approval is required but no approval channel is configured",
                    d.reason
                )));
            }
        }
        let method = self.method(input["method"].as_str())?.clone();
        let proof = if let Some(ap2) = &self.ap2 {
            if !input["mandates"].is_object() {
                return Ok(declined(
                    "AP2: fresh Checkout and Payment Mandates are required for this payment",
                ));
            }
            match ap2
                .verify_pair(&input["mandates"], &total, &input["items"])
                .await
            {
                Ok(row) => Some(row),
                Err(e) => return Ok(declined(&format!("AP2: {e}"))),
            }
        } else {
            None
        };
        if proof
            .as_ref()
            .is_some_and(|v| field(v, "checkoutHash").is_empty())
        {
            return Ok(declined("AP2: missing consent hash"));
        }
        let legacy = format!("pay:{raw}");
        if ident != legacy {
            self.journal.fence_legacy_id(&legacy).await?
        }
        let row = match self
            .journal
            .begin(BeginOperationInput {
                id: Some(id),
                principal: p,
                tool,
                args: &args,
                upstream_idempotent: method.idempotent(),
            })
            .await
        {
            Ok(v) => v.record,
            Err(e) if e.downcast_ref::<OperationError>() == Some(&OperationError::Conflict) => {
                return Ok(declined(&format!(
                    "Idempotency key '{raw}' was already used with different terms"
                )));
            }
            Err(e) => return Err(e),
        };
        if row["status"] != "pending" {
            return self.replay(&row, input).await;
        }
        if let Some(gate) = &self.approvals {
            let result = gate
                .check(
                    p,
                    tool,
                    &args,
                    ApprovalCheck {
                        revision: None,
                        independent: true,
                    },
                )
                .await?;
            if result["kind"] == "pending" {
                return Ok(
                    json!({"result":"needs-approval","approvalId":result["id"],"approvalUrl":result["url"],"fingerprint":fingerprint}),
                );
            }
            if result["kind"] != "approved" {
                self.journal.fail(id, "approval denied").await?;
                return Ok(declined("The payment was denied"));
            }
        }
        let name = method.capabilities().name;
        let mut claim = match PaymentClaim::acquire(&self.journal, id).await {
            Ok(claim) => claim,
            Err(e) if e.downcast_ref::<OperationError>() == Some(&OperationError::Transition) => {
                return Ok(uncertain(id, "Another worker is processing this payment"));
            }
            Err(e) => return Err(e),
        };
        let mut record = json!({"merchant":input["merchant"],"total":total,"fingerprint":fingerprint,"method":name,"providerKey":key,"idempotencyKey":raw});
        if let Some(proof) = proof {
            record["ap2"] = proof;
        }
        if let Err(e) = self.store.set(&terms(id), record.clone(), None).await {
            claim.recover().await?;
            return Err(e);
        }
        if let Recovery::Requeue { consents, .. } = &mut claim.recovery
            && !record["ap2"].is_null()
        {
            *consents = Some((self.store.clone(), Self::consent_keys(&record["ap2"])?));
        }
        if !self.claim_consents(&claim.snapshot, &record["ap2"]).await? {
            claim
                .finish(
                    "failed",
                    Some("consent already redeemed by another operation"),
                )
                .await?;
            return Ok(declined(
                "AP2: this signed consent was already redeemed by another payment operation. Present fresh mandates.",
            ));
        }
        if let Some(budget) = &self.budget {
            let reservation = budget
                .reserve(&Hold {
                    id: hold(&claim.snapshot),
                    principal_id: p.id.clone(),
                    operation_id: ident.clone(),
                    amount: total.clone(),
                    ttl_seconds: None,
                })
                .await;
            match reservation {
                Ok(row) => {
                    if row["state"] == "held"
                        && let Recovery::Requeue { held, .. } = &mut claim.recovery
                    {
                        *held = Some(budget.clone());
                    }
                }
                Err(e) if e.is::<BudgetExceededError>() => {
                    claim
                        .finish("failed", Some(&format!("budget: {e}")))
                        .await?;
                    self.release_consents(&claim.snapshot, &record["ap2"])
                        .await?;
                    return Ok(declined(&format!("Spend limit reached: {e}")));
                }
                Err(e) => {
                    claim.recover().await?;
                    return Err(e);
                }
            }
        }
        match self.journal.get(id, None).await {
            Ok(current) if current.as_ref() != Some(&claim.snapshot) => {
                claim.recover().await?;
                return Ok(uncertain(
                    id,
                    "The operation changed before dispatch. Check its status.",
                ));
            }
            Err(e) => {
                claim.recover().await?;
                return Err(e);
            }
            _ => {}
        }
        // Consume a bounded grant only after the last asynchronous check.
        if let Some(policy) = &self.policy
            && !policy.consume(tool, p, decision.as_ref().and_then(|d| d.rule.as_ref()))
        {
            claim
                .finish(
                    "failed",
                    Some("policy: the permitted use was exhausted by a concurrent call"),
                )
                .await?;
            self.close(&row, "released").await?;
            self.release_consents(&claim.snapshot, &record["ap2"])
                .await?;
            return Ok(declined(
                "Policy: the permitted use was exhausted by a concurrent call; nothing was dispatched",
            ));
        }
        let engine = self.clone();
        let description = input["description"].clone();
        // Hand off the owned request only once all checks have passed.
        // Provider dispatch, durable receipt, archive and budget settlement
        // must continue when the caller disconnects.
        let process = async move {
            engine
                .dispatch(claim, method, record, total, description)
                .await
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => handle.spawn(process).await?,
            Err(_) => process.await,
        }
    }

    async fn dispatch(
        &self,
        mut claim: PaymentClaim,
        method: Arc<dyn PaymentMethod>,
        mut record: Value,
        total: Money,
        description: Value,
    ) -> StoreResult<Value> {
        let row = claim.snapshot.clone();
        let id = field(&row, "id");
        let key = field(&record, "providerKey").to_owned();
        let name = field(&record, "method").to_owned();
        let request = json!({"operationId":id,"idempotencyKey":key,"amount":total,"payee":record["merchant"],"handlerId":method.handler_id(),"description":description});
        claim.recovery = Recovery::MarkUnknown;
        let result = timeout(
            Duration::from_secs(60),
            AssertUnwindSafe(async { method.dispatch(request).await }).catch_unwind(),
        )
        .await;
        let Ok(Ok(Ok(r))) = result else {
            claim
                .finish("unknown", Some("dispatch interrupted"))
                .await?;
            return Ok(uncertain(
                id,
                "The provider outcome is unknown. Reconcile before retrying.",
            ));
        };
        let reason = r["reason"].as_str().unwrap_or("Unverified dispatch");
        if r["ok"] == false && r["definitive"] == true {
            claim.finish("failed", Some(reason)).await?;
            self.close(&row, "released").await?;
            self.release_consents(&claim.snapshot, &record["ap2"])
                .await?;
            return Ok(failed(reason));
        }
        let reference = field(&r, "providerReference");
        if r["ok"] != true
            || reference.is_empty()
            || !matches!(field(&r, "status"), "captured" | "authorized")
        {
            claim.finish("unknown", Some(reason)).await?;
            return Ok(uncertain(id, &format!("Unverified result: {reason}")));
        }
        record["providerReference"] = reference.into();
        let next = if r["status"] == "captured" {
            "Nothing further is needed."
        } else {
            "The payment is authorized; capture completes it."
        };
        let receipt = json!({"operationId":id,"principalId":row["principalId"],"status":r["status"],"payee":record["merchant"],"total":total,"at":stamp((self.now)())?,"nextAction":next,"supportReference":id,"providerReference":reference});
        let durable: StoreResult<()> = async {
            let key_terms = terms(id);
            persist(|| {
                self.store
                    .set(&key_terms, record.clone(), Some(Duration::from_secs(86400)))
            })
            .await?;
            persist(|| self.save(&receipt, &key, Some(&name))).await?;
            self.settle(&row, &total).await?;
            claim.finish("succeeded", Some(reference)).await?;
            Ok(())
        }
        .await;
        if durable.is_err() {
            claim.recover().await?;
            return Ok(uncertain(
                id,
                "Payment evidence could not be saved. Check the provider before paying again.",
            ));
        }
        if let Some(host) = &self.receipts {
            persist(|| host.save(&receipt)).await?;
        }
        Ok(json!({"result":"paid","receipt":receipt}))
    }

    async fn resolution(
        &self,
        id: &str,
        outcome: &str,
        reference: Option<&str>,
        note: Option<&str>,
    ) -> StoreResult<()> {
        persist(|| async {
            match self.journal.reconcile(id, outcome, reference, note).await {
                Ok(_) => Ok(()),
                Err(_)
                    if self.journal.get(id, None).await?.is_some_and(|r| {
                        r["status"] == "reconciled" && r["reconciledAs"] == outcome
                    }) =>
                {
                    Ok(())
                }
                Err(e) => Err(e),
            }
        })
        .await
    }

    /// Resolve or refresh a previous attempt from the original processor's evidence.
    pub async fn reconcile(&self, id: &str) -> StoreResult<Value> {
        let Some(mut row) = self.journal.get(id, None).await? else {
            return Ok(unknown("No operation with that id"));
        };
        // This exceeds the dispatch timeout by a full minute. A dead worker
        // cannot block status-only recovery of a known processor operation.
        if row["status"] == "running"
            && chrono::DateTime::parse_from_rfc3339(field(&row, "updatedAt"))
                .is_ok_and(|at| (self.now)().saturating_sub(at.timestamp_millis()) >= 120_000)
        {
            self.journal.interrupt_payment(&row, true).await?;
            row = self
                .journal
                .get(id, None)
                .await?
                .ok_or(OperationError::Unknown)?;
        }
        let stored = self.load(&terms(id)).await?;
        let receipt = if row["status"] == "succeeded"
            || row["status"] == "reconciled" && row["reconciledAs"] == "succeeded"
        {
            let prior = self.receipt(id).await?.unwrap_or_default();
            let (Some(payee), Some(total)) = (
                stored["merchant"].as_str().or(prior["payee"].as_str()),
                stored.get("total").or(prior.get("total")),
            ) else {
                return Ok(unknown(
                    "Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider",
                ));
            };
            match self.recover(&row, payee, total, None).await {
                Ok(Some(v)) => v,
                Ok(None) => return Ok(unknown("The provider does not know yet; try again later")),
                Err(_) => return Ok(unknown("The provider could not be asked")),
            }
        } else if row["status"] == "unknown" {
            if stored.is_null() {
                return Ok(unknown(&format!(
                    "Terms were not recorded; support must check the provider by idempotency key '{id}'"
                )));
            }
            let key = stored["providerKey"]
                .as_str()
                .unwrap_or_else(|| legacy_key(id));
            let name = stored["method"].as_str();
            let reference = stored["providerReference"].as_str();
            let proof = self.method(name)?.status(key, reference).await?;
            match field(&proof, "state") {
                "failed" => {
                    let detail = proof["detail"].as_str();
                    self.resolution(id, "failed", None, detail).await?;
                    self.release_consents(&row, &stored["ap2"]).await?;
                    self.close(&row, "released").await?;
                    return Ok(
                        json!({"result":"failed","note":detail.unwrap_or("The provider reports failure")}),
                    );
                }
                "captured" | "authorized" | "refunded" => (),
                _ => return Ok(unknown("The provider does not know yet; try again later")),
            }
            let r = self.evidence(
                &row,
                &proof,
                field(&stored, "merchant"),
                &stored["total"],
                reference,
            )?;
            persist(|| self.save(&r, key, name)).await?;
            self.settle(&row, &assert_money(&stored["total"], false, None)?)
                .await?;
            self.resolution(id, "succeeded", r["providerReference"].as_str(), None)
                .await?;
            r
        } else {
            return Ok(unknown(&format!(
                "Operation is {}, nothing to reconcile",
                field(&row, "status")
            )));
        };
        if let Some(host) = &self.receipts {
            host.save(&receipt).await?
        }
        if receipt["status"] == "failed" {
            return Ok(
                json!({"result":"failed","note":"The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review","receipt":receipt}),
            );
        }
        Ok(
            json!({"result":"succeeded","note":format!("Provider reports {}",field(&receipt,"status")),"receipt":receipt}),
        )
    }
}

#[cfg(test)]
mod interruption_tests {
    use super::*;
    use crate::state::MemoryStore;
    use tokio::sync::Notify;

    #[derive(Default)]
    struct Delayed {
        provider: SandboxMethod,
        committed: Notify,
        lost: Notify,
    }
    #[async_trait]
    impl PaymentMethod for Delayed {
        fn capabilities(&self) -> AdapterCapabilities {
            self.provider.capabilities()
        }
        fn handler_id(&self) -> &str {
            self.provider.handler_id()
        }
        fn idempotent(&self) -> bool {
            true
        }
        async fn dispatch(&self, request: Value) -> StoreResult<Value> {
            self.provider.dispatch(request).await?;
            self.committed.notify_one();
            self.lost.notified().await;
            Err("lost reply".into())
        }
        async fn status(&self, key: &str, reference: Option<&str>) -> StoreResult<Value> {
            self.provider.status(key, reference).await
        }
    }

    #[tokio::test]
    async fn stale_cleanup_cannot_release_a_newer_grant() -> StoreResult<()> {
        let engine = PaymentsEngine::new(Arc::new(MemoryStore::new()), vec![]);
        let first = json!({"id":"basket","attempt":1});
        let second = json!({"id":"basket","attempt":2});
        let other = json!({"id":"other","attempt":1});
        let proof = json!({"checkoutHash":"one","openClaimHashes":["two"]});
        assert!(engine.claim_consents(&first, &proof).await?);
        assert!(!engine.claim_consents(&second, &proof).await?);
        engine.release_consents(&first, &proof).await?;
        assert!(engine.claim_consents(&second, &proof).await?);
        engine.release_consents(&first, &proof).await?;
        assert!(!engine.claim_consents(&other, &proof).await?);
        for key in PaymentsEngine::consent_keys(&proof)? {
            let row = engine.load(&key).await?;
            assert_eq!(row["operationId"], "basket");
            assert_eq!(row["attempt"], 2);
        }
        Ok(())
    }

    #[tokio::test]
    async fn dropped_dispatch_is_recovered_by_status_only() -> StoreResult<()> {
        let mut delayed = Delayed::default();
        delayed.provider.allow_in_production = true;
        let method = Arc::new(delayed);
        let engine = Arc::new(PaymentsEngine::new(
            Arc::new(MemoryStore::new()),
            vec![method.clone()],
        ));
        let user = Principal {
            id: "alice".into(),
            name: "Alice".into(),
            scopes: vec![],
            anonymous: false,
            tenant: None,
        };
        let unit = json!({"minor":1000,"format":{"code":"USD","decimals":2}});
        let input = json!({"action":"checkout:pay","merchant":"Bakery","tool":"buy","idempotencyKey":"one",
                         "total":unit, "items":[{"id":"loaf","quantity":1,"unit":unit}]});
        let request = tokio::spawn({
            let (engine, user, input) = (engine.clone(), user.clone(), input.clone());
            async move { engine.pay(&user, &input).await }
        });
        tokio::time::timeout(Duration::from_secs(3), method.committed.notified()).await?;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        method.lost.notify_one();
        let (id, _, _) = engine.resolve(&user, "one").await?;
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if engine
                    .journal
                    .get(&id, None)
                    .await?
                    .is_some_and(|v| v["status"] == "unknown")
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
            StoreResult::Ok(())
        })
        .await??;
        assert_eq!(
            engine.pay(&user, &input).await?["result"],
            "needs-reconcile"
        );
        assert_eq!(engine.reconcile(&id).await?["result"], "succeeded");
        assert_eq!(engine.pay(&user, &input).await?["result"], "already-paid");
        assert_eq!(method.provider.dispatches().len(), 1);
        assert_eq!(method.provider.captures(), 1);
        Ok(())
    }
}
