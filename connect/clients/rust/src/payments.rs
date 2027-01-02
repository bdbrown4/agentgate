use super::*;
use agentgate_connect::payments::{AdapterCapabilities, PaymentMethod};
use agentgate_connect::state::StateStore;
use std::sync::atomic::{AtomicBool, Ordering};

struct StatusFixture(Arc<SandboxMethod>, Value);

#[async_trait::async_trait]
impl PaymentMethod for StatusFixture {
    fn capabilities(&self) -> AdapterCapabilities {
        self.0.capabilities()
    }
    fn handler_id(&self) -> &str {
        self.0.handler_id()
    }
    fn idempotent(&self) -> bool {
        self.0.idempotent()
    }
    async fn dispatch(&self, request: Value) -> StoreResult<Value> {
        self.0.dispatch(request).await
    }
    async fn status(&self, _: &str, _: Option<&str>) -> StoreResult<Value> {
        Ok(self.1.clone())
    }
}

struct ReceiptSnapshot(Value);

#[async_trait::async_trait]
impl agentgate_connect::payments::ReceiptStore for ReceiptSnapshot {
    async fn save(&self, _: &Value) -> StoreResult<()> {
        Ok(())
    }

    async fn get(&self, id: &str) -> StoreResult<Option<Value>> {
        Ok((self.0["operationId"] == id).then(|| self.0.clone()))
    }
}

struct FaultStore {
    inner: SharedStore,
    point: String,
    after: bool,
    fired: AtomicBool,
    persistent: bool,
    reconciled: Arc<AtomicBool>,
}
#[async_trait::async_trait]
impl StateStore for FaultStore {
    fn take_is_atomic(&self) -> bool {
        self.inner.take_is_atomic()
    }
    async fn set(&self, key: &str, v: Value, ttl: Option<Duration>) -> StoreResult<()> {
        let point = if key.starts_with("payments:engine:terms:") {
            if v["providerReference"].is_string() {
                "reference"
            } else {
                "terms"
            }
        } else if key.starts_with("payments:engine:outcome:") {
            "outcome"
        } else {
            ""
        };
        if point == self.point
            && if self.persistent {
                !self.reconciled.load(Ordering::SeqCst)
            } else {
                !self.fired.swap(true, Ordering::SeqCst)
            }
        {
            if self.after {
                self.inner.set(key, v, ttl).await?;
            }
            return Err("injected record failure".into());
        }
        self.inner.set(key, v, ttl).await
    }
    async fn get(&self, k: &str) -> StoreResult<Option<Value>> {
        self.inner.get(k).await
    }
    async fn take(&self, k: &str) -> StoreResult<Option<Value>> {
        self.inner.take(k).await
    }
    async fn add(&self, k: &str, v: Value, t: Option<Duration>) -> StoreResult<bool> {
        let added = self.inner.add(k, v, t).await?;
        if added
            && self.point == "budget-index"
            && k.starts_with("payments:budget:live:")
            && !self.fired.swap(true, Ordering::SeqCst)
        {
            return Err("injected record failure".into());
        }
        Ok(added)
    }
    async fn compare_and_set(
        &self,
        k: &str,
        e: &Value,
        v: Value,
        t: Option<Duration>,
    ) -> StoreResult<bool> {
        self.inner.compare_and_set(k, e, v, t).await
    }
    async fn delete(&self, k: &str) -> StoreResult<()> {
        self.inner.delete(k).await
    }
    async fn incr(&self, k: &str, t: Option<Duration>) -> StoreResult<i64> {
        self.inner.incr(k, t).await
    }
    async fn list(&self, k: &str) -> StoreResult<Vec<String>> {
        self.inner.list(k).await
    }
    async fn clear(&self) -> StoreResult<()> {
        self.inner.clear().await
    }
}

use super::approval::{SITE, exchange_shared};
use agentgate_connect::{
    gateway::{AgentGateway, Options, Principal, approval::*},
    payments::*,
    policy::{PolicyRule, ToolPolicy},
};
fn user(name: &str) -> Principal {
    let scopes = match name {
        "buyer" => vec!["payments:pay".into()],
        "viewer" => vec!["payments:read".into()],
        _ => vec!["payments:read".into(), "payments:pay".into()],
    };
    Principal {
        id: name.into(),
        name: name.into(),
        scopes,
        anonymous: false,
        tenant: None,
    }
}
pub async fn run(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let method = Arc::new(SandboxMethod::new(
        c.get("behaviors")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?
            .unwrap_or_default(),
    ));
    let reconciled = Arc::new(AtomicBool::new(false));
    let state: SharedStore = if let Some(point) = c["fault"].as_str() {
        Arc::new(FaultStore {
            inner: store.clone(),
            point: point.into(),
            after: c["afterWrite"] == true,
            fired: AtomicBool::new(false),
            persistent: c["persistFault"] == true && matches!(point, "reference" | "outcome"),
            reconciled: reconciled.clone(),
        })
    } else {
        store.clone()
    };
    let budget = Arc::new(SpendBudget::new(
        state.clone(),
        serde_json::from_value(c["limits"].clone())?,
    ));
    let provider: Arc<dyn PaymentMethod> = match c.get("evidence") {
        Some(status) => Arc::new(StatusFixture(method.clone(), status.clone())),
        None => method.clone(),
    };
    let mut pay = PaymentsEngine::new(state, vec![provider]);
    pay.budget = Some(budget.clone());
    if let Some(receipt) = c.get("archive") {
        pay.receipts = Some(Arc::new(ReceiptSnapshot(receipt.clone())));
    }
    if let Some(rule) = c.get("rule") {
        pay.policy = Some(Arc::new(ToolPolicy::new([serde_json::from_value::<
            PolicyRule,
        >(rule.clone())?])))
    }
    if c["approvals"] == true {
        pay.approvals = Some(Arc::new(ApprovalGate::new(
            store.clone(),
            ApprovalOptions {
                url: Some(Arc::new(|id| format!("{SITE}/consent/{id}"))),
                ..ApprovalOptions::default()
            },
        )?))
    }
    let engine = Arc::new(pay);
    let mut g =
        AgentGateway::new(Options {
            base_path: "/api".into(),
            authenticators: vec![Arc::new(|key, _| {
                Box::pin(async move {
                    Ok(matches!(key.as_str(), "alice" | "bob" | "viewer" | "buyer")
                        .then(|| user(&key)))
                })
            })],
            ..Options::site("Merchant", SITE)
        })?;
    let unit = Money::new(125, MoneyFormat::new("USD", 2, None)?)?;
    PaymentsSurface::new(
        engine.clone(),
        "Café 🥐",
        Arc::new(CatalogPrice {
            entries: [("茶".into(), unit)].into(),
            revision: "v7".into(),
        }),
    )
    .mount(&mut g)?;
    let g = Arc::new(g);
    let mut steps = vec![];
    let mut id = String::new();
    let mut approval = String::new();
    for s in c["steps"].as_array().ok_or("steps")? {
        let result = match text(s, "action") {
            "pay" => {
                let r = match engine.pay(&user(text(s, "caller")), &s["input"]).await {
                    Err(e) if e.to_string() == "injected record failure" => {
                        steps.push(json!("storage-error"));
                        continue;
                    }
                    result => result?,
                };
                if let Some(x) = r["operationId"]
                    .as_str()
                    .or(r["receipt"]["operationId"].as_str())
                {
                    id = x.to_owned()
                }
                if let Some(x) = r["approvalId"].as_str() {
                    approval = x.to_owned()
                }
                r
            }
            "reconcile" => {
                reconciled.store(true, Ordering::SeqCst);
                engine.reconcile(s["id"].as_str().unwrap_or(&id)).await?
            }
            "decide" => engine
                .approvals
                .as_ref()
                .ok_or("gate")?
                .decide(&approval, text(s, "decision"), Some(&user("reviewer")))
                .await?
                .ok_or("no decision")?["status"]
                .clone(),
            "http" => {
                let r = exchange_shared(g.clone(), s).await?;
                json!({"status":r["status"],"body":serde_json::from_str::<Value>(text(&r,"body"))?})
            }
            _ => return Err("unknown step".into()),
        };
        steps.push(result);
    }
    Ok(
        json!({"steps":steps,"captures":method.captures(),"dispatches":method.dispatches(),"total":budget.window_total("USD").await?}),
    )
}
