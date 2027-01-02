//! In-memory accounting, replay and interruption tests, using local doubles.
use agentgate_connect::{
    AgentGateway,
    gateway::{Options, Principal},
    payments::*,
    policy::{PolicyRule, ToolPolicy},
    state::{MemoryStore, SharedStore, StateStore, StoreResult},
};
use async_trait::async_trait;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::Duration,
};
use tokio::sync::Notify;
use tokio::time::timeout;
mod support;
use support::Flaky;

fn user() -> Principal {
    Principal {
        id: "alice".into(),
        name: "Alice".into(),
        anonymous: false,
        tenant: None,
        scopes: vec!["payments:pay".into(), "payments:quote".into()],
    }
}
fn money(n: u64) -> Money {
    Money::new(n, MoneyFormat::new("USD", 2, None).unwrap()).unwrap()
}
fn input(key: &str) -> Value {
    json!({"merchant":"Local","action":"checkout:pay","tool":"pay","idempotencyKey":key,"total":money(250),"items":[{"id":"tea","unit":money(125),"quantity":2}]})
}
fn hold(id: &str) -> Hold {
    Hold {
        id: id.into(),
        operation_id: id.into(),
        principal_id: "alice".into(),
        amount: money(250),
        ttl_seconds: None,
    }
}
fn limit(cap: Option<u64>) -> SpendLimit {
    SpendLimit {
        currency: "USD".into(),
        decimals: 2,
        per_operation: Some(250),
        per_window: cap,
        window_seconds: Some(86400),
    }
}

#[test]
fn budget_configuration_rejects_misspelled_limits() {
    let wire = json!({
        "currency": "USD", "decimals": 2, "perOperation": 250,
        "perWindow": 500, "windowSeconds": 86400
    });
    let valid: SpendLimit = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(valid.per_window, Some(500));
    assert_eq!(serde_json::to_value(valid).unwrap(), wire);
    let minimal = json!({"currency": "JPY", "decimals": 0, "perWindow": 0});
    let valid: SpendLimit = serde_json::from_value(minimal.clone()).unwrap();
    assert_eq!(valid.per_window, Some(0));
    assert_eq!(serde_json::to_value(valid).unwrap(), minimal);
    assert!(
        serde_json::from_str::<SpendLimit>(
            r#"{"currency":"USD","decimals":2,"perWindow":20,"perWindow":30}"#
        )
        .is_err()
    );
    for (key, typo) in [
        ("perOperation", "per_operation"),
        ("perWindow", "per_window"),
        ("windowSeconds", "windowSecond"),
    ] {
        let mut null = wire.clone();
        null[key] = Value::Null;
        assert!(serde_json::from_value::<SpendLimit>(null).is_err(), "{key}");
        let mut invalid = wire.clone();
        invalid[typo] = invalid.as_object_mut().unwrap().remove(key).unwrap();
        assert!(
            serde_json::from_value::<SpendLimit>(invalid).is_err(),
            "{typo}"
        );
    }
}

fn provider(modes: &[&str]) -> Arc<SandboxMethod> {
    let mut p = SandboxMethod::new(modes.iter().map(|s| s.to_string()).collect());
    p.allow_in_production = true;
    Arc::new(p)
}

#[tokio::test]
async fn budget_checks_each_currency_before_use() {
    let store = Arc::new(MemoryStore::new());
    let usd = limit(Some(500));
    let mut jpy = limit(Some(0));
    jpy.currency = "JPY".into();
    jpy.decimals = 0;
    assert!(SpendBudget::try_new(store.clone(), vec![usd.clone(), jpy.clone()]).is_ok());
    for bad in [
        usd.clone(),
        SpendLimit {
            currency: "usd".into(),
            ..jpy.clone()
        },
        SpendLimit {
            decimals: 19,
            ..jpy.clone()
        },
        SpendLimit {
            per_operation: Some(MAX_MINOR + 1),
            ..jpy.clone()
        },
        SpendLimit {
            per_window: Some(MAX_MINOR + 1),
            ..jpy.clone()
        },
        SpendLimit {
            window_seconds: Some(0),
            ..jpy.clone()
        },
        SpendLimit {
            window_seconds: Some(9_000_000_001),
            ..jpy.clone()
        },
    ] {
        let rules = vec![usd.clone(), bad];
        assert!(SpendBudget::try_new(store.clone(), rules.clone()).is_err());
        let b = SpendBudget::new(store.clone(), rules);
        assert!(b.reserve(&hold("one")).await.is_err());
    }
}

#[tokio::test]
async fn replay_incomplete_hold_counts_against_cap_and_released_can_reopen() -> StoreResult<()> {
    let db = Arc::new(Flaky::default());
    let b = SpendBudget::new(db.clone(), vec![limit(Some(250))]);
    let first = b.reserve(&hold("one")).await?;
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert_eq!(b.reserve(&hold("one")).await?, first);
    db.once("cas", "payments:budget:live:");
    let err = b.reserve(&hold("two")).await.unwrap_err();
    assert!(!err.is::<BudgetExceededError>());
    db.checked();
    for _ in 0..2 {
        let e = b.reserve(&hold("two")).await.unwrap_err();
        assert!(e.is::<BudgetExceededError>());
        assert!(e.to_string().contains("2.50 USD"));
    }
    assert_eq!(b.window_total("USD").await?, 250);
    b.release("one").await?;
    assert_eq!(b.reserve(&hold("two")).await?["state"], "held");
    assert_eq!(b.window_total("USD").await?, 250);
    let mut large = hold("large");
    large.amount = money(251);
    assert!(
        b.reserve(&large)
            .await
            .unwrap_err()
            .to_string()
            .contains("2.51 USD")
    );
    Ok(())
}
#[tokio::test]
async fn transient_busy_never_declines_payment_and_per_operation_skips_index() -> StoreResult<()> {
    let db = Arc::new(MemoryStore::new());
    let b = SpendBudget::new(db.clone(), vec![limit(None)]);
    db.set(
        "payments:budget:reservation:busy:lock",
        json!({"owner":"elsewhere"}),
        None,
    )
    .await?;
    assert!(
        !b.reserve(&hold("busy"))
            .await
            .unwrap_err()
            .is::<BudgetExceededError>()
    );
    b.reserve(&hold("one")).await?;
    assert_eq!(b.window_total("USD").await?, 250);
    b.reserve(&hold("two")).await?;
    assert_eq!(b.window_total("USD").await?, 500);
    assert!(db.get("payments:budget:live:USD").await?.is_none());
    let b = SpendBudget::new(db, vec![limit(Some(500))]);
    assert!(
        b.reserve(&hold("three"))
            .await
            .unwrap_err()
            .is::<BudgetExceededError>()
    );
    Ok(())
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reservation_contention_cannot_create_spurious_declines() -> StoreResult<()> {
    let b = SpendBudget::new(Arc::new(MemoryStore::new()), vec![limit(Some(16000))]);
    let mut set = tokio::task::JoinSet::new();
    for i in 0..64 {
        let b = b.clone();
        set.spawn(async move { b.reserve(&hold(&i.to_string())).await });
    }
    while let Some(r) = set.join_next().await {
        assert_eq!(r??["state"], "held");
    }
    assert_eq!(b.window_total("USD").await?, 16000);
    Ok(())
}
#[tokio::test]
async fn late_confirmation_repairs_expired_spend_once_even_concurrently() -> StoreResult<()> {
    let now = Arc::new(AtomicI64::new(1_700_000_000_000));
    let reader = now.clone();
    let db = Arc::new(MemoryStore::with_clock(
        move || reader.load(Ordering::Relaxed),
        Duration::from_secs(60),
    ));
    let p = provider(&["commit-then-drop"]);
    let mut b = SpendBudget::new(db.clone(), vec![limit(Some(250))]);
    let reader = now.clone();
    b.now = Arc::new(move || reader.load(Ordering::Relaxed));
    let b = Arc::new(b);
    let mut e = PaymentsEngine::new(db, vec![p.clone()]);
    e.budget = Some(b.clone());
    let r = e.pay(&user(), &input("first")).await?;
    assert_eq!(r["result"], "needs-reconcile");
    let id = r["operationId"].as_str().unwrap();
    now.fetch_add(1_000_000, Ordering::Relaxed);
    assert_eq!(b.window_total("USD").await?, 0);
    let (a, c) = tokio::join!(e.reconcile(id), e.reconcile(id));
    assert_eq!(a?["result"], "succeeded");
    assert_eq!(c?["result"], "succeeded");
    assert_eq!(b.window_total("USD").await?, 250);
    assert_eq!(
        e.pay(&user(), &input("second")).await?["result"],
        "declined"
    );
    assert_eq!(p.captures(), 1);
    Ok(())
}
#[tokio::test]
async fn lost_claim_and_receipt_writes_are_repaired_without_redispatch() -> StoreResult<()> {
    let db = Arc::new(Flaky::default());
    let p = provider(&[]);
    let e = PaymentsEngine::new(db.clone(), vec![p.clone()]);
    db.once("after_cas", "operations:op:");
    db.once("set", "payments:engine:outcome:");
    let r = e.pay(&user(), &input("one")).await?;
    assert_eq!(r["result"], "paid");
    db.checked();
    assert_eq!(
        e.pay(&user(), &input("one")).await?["result"],
        "already-paid"
    );
    assert_eq!(p.dispatches().len(), 1);
    Ok(())
}
struct Authority(AtomicBool);
#[async_trait]
impl ConsentVerifier for Authority {
    fn merchant_id(&self) -> &str {
        "merchant"
    }
    async fn verify_pair(&self, _: &Value, _: &Money, _: &Value) -> StoreResult<Value> {
        if self.0.load(Ordering::Relaxed) {
            return Err("expired".into());
        }
        Ok(json!({"checkoutHash":"local-consent"}))
    }
}
#[tokio::test]
async fn journal_cancellation_during_reservation_stops_dispatch_and_frees_hold() -> StoreResult<()>
{
    let db = Arc::new(Flaky::default());
    let processor = provider(&[]);
    let budget = Arc::new(SpendBudget::new(db.clone(), vec![limit(Some(250))]));
    let mut engine = PaymentsEngine::new(db.clone(), vec![processor.clone()]);
    engine.budget = Some(budget.clone());
    let journal = engine.journal.clone();
    db.once("pause_after_add", "payments:budget:live:");
    let call = tokio::spawn(async move { engine.pay(&user(), &input("cancel")).await });
    timeout(Duration::from_secs(3), db.paused.notified()).await?;
    let ids = db.list("operations:op:pay2:").await?;
    assert_eq!(ids.len(), 1);
    let row = db.get(&ids[0]).await?.unwrap();
    let id = row["id"].as_str().unwrap();
    journal.cancel(id, Some(&user())).await?;
    db.resume.notify_one();
    let joined = timeout(Duration::from_secs(3), call).await?;
    let payment = joined?;
    let result = payment?;
    db.checked();
    assert!(processor.dispatches().is_empty());
    assert_eq!(result["result"], "needs-reconcile");
    assert_eq!(journal.get(id, None).await?.unwrap()["status"], "cancelled");
    assert_eq!(budget.window_total("USD").await?, 0);
    Ok(())
}

#[tokio::test]
async fn dropped_request_during_reservation_releases_before_requeue() -> StoreResult<()> {
    let db = Arc::new(Flaky::default());
    let processor = provider(&[]);
    let budget = Arc::new(SpendBudget::new(db.clone(), vec![limit(Some(250))]));
    let mut engine = PaymentsEngine::new(db.clone(), vec![processor.clone()]);
    engine.budget = Some(budget.clone());
    db.once("pause_after_add", "payments:budget:live:");
    let request = tokio::spawn({
        let engine = engine.clone();
        async move { engine.pay(&user(), &input("dropped")).await }
    });
    timeout(Duration::from_secs(3), db.paused.notified()).await?;
    let ids = db.list("operations:op:pay2:").await?;
    assert_eq!(ids.len(), 1);
    assert_eq!(budget.window_total("USD").await?, 250);
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    db.resume.notify_one();
    timeout(Duration::from_secs(3), async {
        while db.get(&ids[0]).await?.unwrap()["status"] != "pending" {
            tokio::task::yield_now().await;
        }
        StoreResult::Ok(())
    })
    .await??;
    db.checked();
    assert!(processor.dispatches().is_empty());
    assert_eq!(budget.window_total("USD").await?, 0);
    assert_eq!(engine.pay(&user(), &input("next")).await?["result"], "paid");
    assert_eq!(processor.captures(), 1);
    Ok(())
}

#[tokio::test]
async fn a_store_error_during_cleanup_is_not_an_inactive_hold() -> StoreResult<()> {
    let db = Arc::new(Flaky::default());
    let processor = provider(&["fail-before"]);
    let budget = Arc::new(SpendBudget::new(db.clone(), vec![limit(Some(250))]));
    let mut engine = PaymentsEngine::new(db.clone(), vec![processor.clone()]);
    engine.budget = Some(budget.clone());
    let missing = budget.release("absent").await.unwrap_err();
    assert_eq!(missing.to_string(), "reservation missing");

    // Only arm the read failure after the payment owns a live hold.
    db.once("pause_read_running", "operations:op:pay2:");
    let call = tokio::spawn(async move { engine.pay(&user(), &input("release")).await });
    timeout(Duration::from_secs(3), db.paused.notified()).await?;
    db.fail_once("get", "payments:budget:reservation:", "reservation missing");
    db.resume.notify_one();
    let error = timeout(Duration::from_secs(3), call).await??.unwrap_err();
    assert_eq!(error.to_string(), "reservation missing");
    db.checked();
    assert_eq!(processor.dispatches().len(), 1);
    assert_eq!(budget.window_total("USD").await?, 250);
    Ok(())
}

#[tokio::test]
async fn interrupted_ownership_read_releases_the_hold_before_retry() -> StoreResult<()> {
    for drop_request in [false, true] {
        let db = Arc::new(Flaky::default());
        let processor = provider(&[]);
        let budget = Arc::new(SpendBudget::new(db.clone(), vec![limit(Some(250))]));
        let mut engine = PaymentsEngine::new(db.clone(), vec![processor.clone()]);
        engine.ap2 = Some(Arc::new(Authority(AtomicBool::new(false))));
        engine.budget = Some(budget.clone());
        engine.policy = Some(Arc::new(ToolPolicy::new([PolicyRule::allow_once(Some(
            "pay",
        ))])));
        let mut purchase = input("interrupted");
        purchase["mandates"] = json!({});

        let operations = "operations:op:pay2:";
        if drop_request {
            db.once("pause_read_running", operations);
            let request = tokio::spawn({
                let (engine, purchase) = (engine.clone(), purchase.clone());
                async move { engine.pay(&user(), &purchase).await }
            });
            timeout(Duration::from_secs(3), db.paused.notified()).await?;
            request.abort();
            assert!(request.await.unwrap_err().is_cancelled());
        } else {
            db.once("read_running", operations);
            assert!(engine.pay(&user(), &purchase).await.is_err());
        }
        db.checked();

        // Dropping an Axum request schedules asynchronous cleanup. Pending
        // is the point at which another worker can claim this attempt again.
        let ids = db.list(operations).await?;
        assert_eq!(ids.len(), 1);
        timeout(Duration::from_secs(3), async {
            while db.get(&ids[0]).await?.unwrap()["status"] != "pending" {
                tokio::task::yield_now().await;
            }
            StoreResult::Ok(())
        })
        .await??;
        assert!(processor.dispatches().is_empty());
        assert_eq!(budget.window_total("USD").await?, 0);
        let marker = db.get("payments:ap2:consent:local-consent").await?.unwrap();
        assert_eq!(marker["status"], "released");

        for expected in ["paid", "already-paid"] {
            assert_eq!(engine.pay(&user(), &purchase).await?["result"], expected);
        }
        assert_eq!(processor.dispatches().len(), 1);
        assert_eq!(budget.window_total("USD").await?, 250);
    }
    Ok(())
}

#[tokio::test]
async fn consumed_policy_and_expired_mandate_do_not_hide_paid_result() -> StoreResult<()> {
    for policy in [true, false] {
        let p = provider(&[]);
        let mut engine = PaymentsEngine::new(Arc::new(MemoryStore::new()), vec![p.clone()]);
        let authority = Arc::new(Authority(AtomicBool::new(false)));
        engine.ap2 = Some(authority.clone());
        if policy {
            engine.policy = Some(Arc::new(ToolPolicy::new([PolicyRule::allow_once(Some(
                "pay",
            ))])));
        }
        let mut req = input("one");
        req["mandates"] = json!({});
        assert_eq!(engine.pay(&user(), &req).await?["result"], "paid");
        authority.0.store(true, Ordering::Relaxed);
        assert_eq!(engine.pay(&user(), &req).await?["result"], "already-paid");
        let mut other = user();
        other.id = "bob".into();
        assert_eq!(engine.pay(&other, &req).await?["result"], "declined");
        req["merchant"] = "Other".into();
        let conflict = engine.pay(&user(), &req).await?;
        assert_eq!(conflict["result"], "declined");
        assert!(conflict.get("receipt").is_none());
        req["idempotencyKey"] = "another".into();
        assert_eq!(engine.pay(&user(), &req).await?["result"], "declined");
        assert_eq!(p.dispatches().len(), 1);
    }
    Ok(())
}

struct NonIdempotent(Arc<SandboxMethod>);
#[async_trait]
impl PaymentMethod for NonIdempotent {
    fn capabilities(&self) -> AdapterCapabilities {
        self.0.capabilities()
    }
    fn handler_id(&self) -> &str {
        self.0.handler_id()
    }
    fn idempotent(&self) -> bool {
        false
    }
    async fn dispatch(&self, r: Value) -> StoreResult<Value> {
        self.0.dispatch(r).await
    }
    async fn status(&self, k: &str, r: Option<&str>) -> StoreResult<Value> {
        self.0.status(k, r).await
    }
}
#[tokio::test]
async fn unknown_non_idempotent_charge_never_requeued_and_stale_claim_can_reconcile()
-> StoreResult<()> {
    let p = provider(&["commit-then-drop"]);
    let db: SharedStore = Arc::new(MemoryStore::new());
    let e = PaymentsEngine::new(db.clone(), vec![Arc::new(NonIdempotent(p.clone()))]);
    let r = e.pay(&user(), &input("one")).await?;
    let id = r["operationId"].as_str().unwrap();
    let attempt = e.journal.retry(id, None, false).await?;
    assert!(!attempt.allowed);
    let mut stale = attempt.record;
    assert_eq!(stale["upstreamIdempotent"], false);
    stale["status"] = "running".into();
    stale["updatedAt"] = "2000-01-01T00:00:00.000Z".into();
    db.set(&format!("operations:op:{id}"), stale, None).await?;
    assert_eq!(e.reconcile(id).await?["result"], "succeeded");
    assert_eq!(p.dispatches().len(), 1);
    Ok(())
}

#[derive(Default)]
struct Archive {
    start: Notify,
    release: Notify,
    done: Notify,
}
#[async_trait]
impl ReceiptStore for Archive {
    async fn save(&self, _: &Value) -> StoreResult<()> {
        self.start.notify_one();
        self.release.notified().await;
        self.done.notify_one();
        Ok(())
    }
    async fn get(&self, _: &str) -> StoreResult<Option<Value>> {
        Ok(None)
    }
}
#[tokio::test]
async fn lost_waiter_does_not_stop_accounting_or_archive() -> StoreResult<()> {
    let db = Arc::new(MemoryStore::new());
    let p = provider(&[]);
    let archive = Arc::new(Archive::default());
    let mut e = PaymentsEngine::new(db.clone(), vec![p.clone()]);
    e.receipts = Some(archive.clone());
    e.budget = Some(Arc::new(SpendBudget::new(
        db.clone(),
        vec![limit(Some(250))],
    )));
    let input = input("one");
    let buyer = user();
    let mut task = Box::pin(e.pay(&buyer, &input));
    tokio::select! {
        res=&mut task=>panic!("unexpected {res:?}"),
        r=timeout(Duration::from_secs(3),archive.start.notified())=>r?,
    }
    drop(task);
    archive.release.notify_one();
    timeout(Duration::from_secs(3), archive.done.notified()).await?;
    let row = e.pay(&buyer, &input).await?;
    let id = row["receipt"]["operationId"].as_str().unwrap();
    assert_eq!(
        db.get(&format!("payments:budget:reservation:{id}:1"))
            .await?
            .unwrap()["state"],
        "settled"
    );
    assert_eq!(p.dispatches().len(), 1);
    Ok(())
}

struct Prices;
#[async_trait]
impl PriceResolver for Prices {
    async fn price(&self, id: &str, q: u64) -> StoreResult<Money> {
        if id == "bad" {
            return Err("internal pricing details".into());
        }
        Ok(money(q * 125))
    }
    async fn revision(&self) -> StoreResult<String> {
        Ok("one".into())
    }
}
#[tokio::test]
async fn payment_transport_formats_totals_and_masks_pricing_errors() -> StoreResult<()> {
    let mut opts = Options::site("Test", "https://test.example");
    opts.authenticators
        .push(Arc::new(|_, _| Box::pin(async { Ok(Some(user())) })));
    let mut g = AgentGateway::new(opts)?;
    let method = provider(&[]);
    let e = Arc::new(PaymentsEngine::new(
        Arc::new(MemoryStore::new()),
        vec![method.clone()],
    ));
    assert!(e.pay(&user(), &input(&"a".repeat(256))).await.is_err());
    PaymentsSurface::new(e, "Local", Arc::new(Prices)).mount(&mut g)?;
    let g = Arc::new(g);
    let req = |path: &str, v: Value| {
        Request::builder()
            .uri(path)
            .method("POST")
            .header("host", "test.example")
            .header("authorization", "Bearer local")
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap()
    };
    let r = g
        .handle(req(
            "/payments/pay",
            json!({"item":"bad","idempotencyKey":"test"}),
        ))
        .await;
    assert_eq!(r.status(), 500);
    let bytes = to_bytes(r.into_body(), 1 << 20).await?;
    assert!(!String::from_utf8_lossy(&bytes).contains("pricing details"));
    let r = g
        .handle(req(
            "/payments/pay",
            json!({"item":"tea","idempotencyKey":"a".repeat(256)}),
        ))
        .await;
    assert_eq!(r.status(), 400);
    let r=g.handle(req("/mcp",json!({"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"payments__pay","arguments":{"item":"tea","quantity":2,"idempotencyKey":"a".repeat(255)}}}))).await;
    let v: Value = serde_json::from_slice(&to_bytes(r.into_body(), 1 << 20).await?)?;
    assert!(
        v["result"]["content"][0]["text"]
            .as_str()
            .is_some_and(|t| t.contains("2.50 USD")),
        "{v}"
    );
    assert_eq!(method.captures(), 1);
    Ok(())
}

#[tokio::test]
async fn sandbox_requires_explicit_opt_in() {
    // A fresh process owns its environment. Never alter other tests' sandbox policy.
    let guard = "AGENTGATE_TEST_SANDBOX_CASE";
    if let Ok(case) = std::env::var(guard) {
        let enabled = case == "enabled";
        for secret in [None, Some("test-key")] {
            assert_eq!(
                SandboxAcpMerchant::new(Default::default(), "USD", None, secret).is_ok(),
                enabled
            );
            assert_eq!(SandboxMppMethod::new(secret).is_ok(), enabled);
        }
        let method = SandboxMethod::new(vec![]);
        let result = method
            .dispatch(json!({"idempotencyKey":"local"}))
            .await
            .unwrap();
        assert_eq!(result["ok"], enabled);
        assert_eq!(method.captures(), usize::from(enabled));
        return;
    }
    for case in ["default", "production", "enabled"] {
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", "sandbox_requires_explicit_opt_in"])
            .env(guard, case)
            .env_remove("AGENTGATE_ALLOW_SANDBOX")
            .env_remove("NODE_ENV");
        if case != "default" {
            cmd.env("AGENTGATE_ALLOW_SANDBOX", "1");
        }
        if case == "production" {
            cmd.env("NODE_ENV", "Production");
        }
        let result = cmd.output().unwrap();
        assert!(result.status.success(), "{result:?}");
    }
}

#[tokio::test]
async fn requester_cannot_approve_their_own_charge() -> StoreResult<()> {
    use agentgate_connect::gateway::approval::{ApprovalGate, ApprovalOptions};
    let db = Arc::new(MemoryStore::new());
    let provider = provider(&[]);
    let mut engine = PaymentsEngine::new(db.clone(), vec![provider.clone()]);
    let gate = Arc::new(ApprovalGate::new(
        db,
        ApprovalOptions {
            url: Some(Arc::new(|id| format!("https://shop.example/approve/{id}"))),
            ..Default::default()
        },
    )?);
    engine.approvals = Some(gate.clone());
    let who = user();
    let basket = input("independent");
    let first = engine.pay(&who, &basket).await?;
    assert_eq!(first["result"], "needs-approval");
    gate.decide(first["approvalId"].as_str().unwrap(), "approve", Some(&who))
        .await?;
    let second = engine.pay(&who, &basket).await?;
    assert_eq!(second["result"], "needs-approval");
    assert!(provider.dispatches().is_empty());
    Ok(())
}
