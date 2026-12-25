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
        !self.allow_in_production && std::env::var("NODE_ENV").is_ok_and(|v| v == "production")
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
                json!({"ok":false,"definitive":true,"reason":"SandboxMethod is simulated and refuses to run in production"}),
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

// An Axum request can be dropped at any await. Only the exact running
// snapshot is eligible for cleanup. Once dispatch starts, recovery can
// only ask for provider evidence and must never requeue the operation.
struct PaymentClaim {
    journal: OperationJournal,
    snapshot: Value,
    dispatched: bool,
    armed: bool,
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
                dispatched: false,
                armed: true,
            })
        };
        // Shield the claiming CAS itself. A cancelled waiter drops the
        // returned guard even if the DB committed just before cancellation.
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => handle.spawn(acquire).await?,
            Err(_) => acquire.await,
        }
    }
    async fn recover(&mut self) -> StoreResult<()> {
        self.journal
            .interrupt_payment(&self.snapshot, self.dispatched)
            .await?;
        self.armed = false;
        Ok(())
    }
}
impl Drop for PaymentClaim {
    fn drop(&mut self) {
        if self.armed
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let journal = self.journal.clone();
            let snapshot = self.snapshot.take();
            let dispatched = self.dispatched;
            handle.spawn(async move {
                let _ = journal.interrupt_payment(&snapshot, dispatched).await;
            });
        }
    }
}

/// Shared engine for scoped host-priced operations. Never re-dispatch an uncertain result.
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
        if let Some(host) = &self.receipts
            && let Some(r) = host.get(id).await?
        {
            return Ok(Some(r));
        }
        Ok(self.load(&outcome(id)).await?.get("receipt").cloned())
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
    async fn close(&self, row: &Value, status: &str) -> StoreResult<()> {
        if let Some(budget) = &self.budget
            && let Err(e) = budget.reconcile(&hold(row), status).await
            && !matches!(
                e.to_string().as_str(),
                "reservation missing" | "reservation already closed"
            )
        {
            return Err(e);
        }
        Ok(())
    }
    /// Dispatch only after merchant pricing and scope checks. Unknown outcomes are never retried here.
    pub async fn pay(&self, p: &Principal, input: &Value) -> StoreResult<Value> {
        let raw = field(input, "idempotencyKey");
        if raw.trim().is_empty() {
            return Err("A payment needs a stable idempotency key".into());
        }
        let total = assert_money(&input["total"], false, None)?;
        let fingerprint = Self::fingerprint(input)?;
        let tool = field(input, "tool");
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
        let (ident, key, ambiguous) = self.resolve(p, raw).await?;
        let id = &ident;
        if ambiguous {
            return Ok(uncertain(
                id,
                "Both a 2.0.1 and a scoped record exist for this key and owner; reconcile against the provider before paying again",
            ));
        }
        if let Some(v) = &proof {
            let hash = field(v, "checkoutHash");
            if hash.is_empty() {
                return Ok(declined("AP2: missing consent hash"));
            }
            let consent = format!("payments:ap2:consent:{hash}");
            if !self
                .store
                .add(&consent, json!({"operationId":id,"at":(self.now)()}), None)
                .await?
                && self.load(&consent).await?["operationId"] != ident
            {
                return Ok(declined(
                    "AP2: this signed consent was already redeemed by another payment operation; present fresh mandates",
                ));
            }
        }
        let legacy = format!("pay:{raw}");
        if ident != legacy {
            self.journal.fence_legacy_id(&legacy).await?
        }
        let args = json!({"action":input["action"],"merchant":input["merchant"],"total":total.to_terms(),"fingerprint":fingerprint});
        let row = match self
            .journal
            .begin(BeginOperationInput {
                id: Some(id),
                principal: p,
                tool,
                args: &args,
                upstream_idempotent: true,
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
        let method = self.method(input["method"].as_str())?;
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
        if let Some(b) = &self.budget
            && let Err(e) = b
                .reserve(&Hold {
                    id: hold(&claim.snapshot),
                    principal_id: p.id.clone(),
                    operation_id: ident.clone(),
                    amount: total.clone(),
                    ttl_seconds: None,
                })
                .await
        {
            if !e.is::<BudgetExceededError>() {
                claim.recover().await?;
                return Err(e);
            }
            self.journal.fail(id, &format!("budget: {e}")).await?;
            claim.armed = false;
            return Ok(declined(&format!("Spend limit reached: {e}")));
        }
        if let Some(policy) = &self.policy
            && !policy.consume(tool, p, decision.as_ref().and_then(|d| d.rule.as_ref()))
        {
            self.journal
                .fail(
                    id,
                    "policy: the permitted use was exhausted by a concurrent call",
                )
                .await?;
            claim.armed = false;
            self.close(&row, "released").await?;
            return Ok(declined(
                "Policy: the permitted use was exhausted by a concurrent call; nothing was dispatched",
            ));
        }
        claim.dispatched = true;
        let dispatch=method.dispatch(json!({"operationId":id,"idempotencyKey":key,"amount":total,"payee":input["merchant"],"handlerId":method.handler_id(),"description":input["description"]})).await;
        let Ok(r) = dispatch else {
            self.journal
                .mark_unknown(id, Some("dispatch threw"))
                .await?;
            claim.armed = false;
            return Ok(uncertain(
                id,
                "The payment result is unknown; it will be reconciled, not retried blindly",
            ));
        };
        let reason = r["reason"].as_str().unwrap_or("Unverified dispatch");
        if r["ok"] == false && r["definitive"] == true {
            self.journal.fail(id, reason).await?;
            claim.armed = false;
            self.close(&row, "released").await?;
            return Ok(failed(reason));
        }
        let reference = field(&r, "providerReference");
        if r["ok"] != true
            || reference.is_empty()
            || !matches!(field(&r, "status"), "captured" | "authorized")
        {
            self.journal.mark_unknown(id, Some(reason)).await?;
            claim.armed = false;
            return Ok(uncertain(id, &format!("Unverified result: {reason}")));
        }
        record["providerReference"] = reference.into();
        let next = if r["status"] == "captured" {
            "Nothing further is needed."
        } else {
            "The payment is authorized; capture completes it."
        };
        let receipt = json!({"operationId":id,"principalId":p.id,"status":r["status"],"payee":input["merchant"],"total":total,"at":stamp((self.now)())?,"nextAction":next,"supportReference":id,"providerReference":reference});
        let durable: StoreResult<()> = async {
            self.store
                .set(&terms(id), record, Some(Duration::from_secs(86400)))
                .await?;
            self.save(&receipt, &key, Some(&name)).await?;
            self.journal.succeed(id, Some(reference)).await?;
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
        claim.armed = false;
        self.close(&row, "settled").await?;
        if let Some(host) = &self.receipts {
            host.save(&receipt).await?;
        }
        Ok(json!({"result":"paid","receipt":receipt}))
    }

    /// Resolve or refresh a previous attempt from the original processor's evidence.
    pub async fn reconcile(&self, id: &str) -> StoreResult<Value> {
        let Some(row) = self.journal.get(id, None).await? else {
            return Ok(unknown("No operation with that id"));
        };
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
                    self.journal.reconcile(id, "failed", None, detail).await?;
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
            self.save(&r, key, name).await?;
            self.journal
                .reconcile(id, "succeeded", reference, None)
                .await?;
            self.close(&row, "settled").await?;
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
            std::future::pending().await
        }
        async fn status(&self, key: &str, reference: Option<&str>) -> StoreResult<Value> {
            self.provider.status(key, reference).await
        }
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
