//! Simulated merchant and processor handles. No funds, accounts or network.
use agentgate_connect::{
    AgentGateway,
    gateway::{
        Options, Principal,
        approval::{ApprovalGate, ApprovalOptions},
    },
    payments::*,
    state::{StateStore, StoreResult},
};
use async_trait::async_trait;
use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, Request},
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};
mod support;
use support::Flaky;

struct Shop {
    currency: &'static str,
    mode: &'static str,
    seen: AtomicUsize,
    orders: AtomicUsize,
    started: Notify,
    ready: Notify,
}
#[async_trait]
impl AcpMerchantHost for Shop {
    fn name(&self) -> &str {
        "Café"
    }
    fn currency(&self) -> &str {
        self.currency
    }
    fn handlers(&self) -> Vec<Value> {
        vec![json!({"id":"demo"})]
    }
    fn fulfillment_options(&self) -> Vec<Value> {
        vec![
            json!({"type":"digital","id":"digital"}),
            json!({"type":"shipping","id":"express"}),
        ]
    }
    async fn line_items(&self, items: &[AcpItem]) -> StoreResult<Vec<AcpPricedItem>> {
        Ok(items
            .iter()
            .map(|item| AcpPricedItem {
                item: item.clone(),
                unit_amount: 500,
                name: Some("Tea".to_owned()),
            })
            .collect())
    }
    async fn totals(&self, items: &[AcpPricedItem]) -> StoreResult<AcpTotals> {
        let subtotal = items.iter().map(|i| i.item.quantity * i.unit_amount).sum();
        Ok(AcpTotals {
            currency: self.currency.into(),
            subtotal,
            total: subtotal,
            discount: 0,
            tax: 0,
            shipping: 0,
        })
    }
    async fn totals_for_selection(
        &self,
        items: &[AcpPricedItem],
        selection: &[Value],
    ) -> StoreResult<AcpTotals> {
        let mut t = self.totals(items).await?;
        if selection.iter().any(|v| v["type"] == "shipping") {
            t.shipping = 100;
            t.total += 100;
        }
        Ok(t)
    }
    async fn validate_token(&self, t: AcpTokenInput<'_>) -> StoreResult<()> {
        if self.seen.fetch_add(1, Ordering::Relaxed) == 0 && self.mode == "pause-validation" {
            self.started.notify_one();
            self.ready.notified().await;
        }
        if t.token != "local-token" {
            return Err("bad".into());
        }
        Ok(())
    }
    async fn redeem_token(&self, _: AcpTokenInput<'_>) -> StoreResult<String> {
        if self.mode == "pause-redemption" {
            self.started.notify_one();
            self.ready.notified().await;
        }
        Ok("local-reference".into())
    }
    async fn create_order(&self, session: &Value, _: &str, _: &str) -> StoreResult<Value> {
        assert_eq!(session["buyer"]["first_name"], "Jo");
        if self.orders.fetch_add(1, Ordering::Relaxed) == 0 {
            match self.mode {
                "interrupt" => {
                    self.started.notify_one();
                    self.ready.notified().await;
                }
                "panic" => panic!("simulated merchant panic"),
                "order-failed" => return Err("internal merchant details".into()),
                _ => (),
            }
        }
        Ok(json!({"id":"one"}))
    }
}
struct Example {
    g: Arc<AgentGateway>,
    shop: Arc<Shop>,
    surface: Arc<AcpSurface>,
    provider: Arc<SandboxMethod>,
    store: Arc<Flaky>,
    now: Arc<AtomicI64>,
}
impl Example {
    fn new(mode: &'static str, currency: &'static str) -> StoreResult<Self> {
        let mut options = Options::site("Demo", "https://shop.example");
        options.authenticators.push(Arc::new(|_, _| {
            Box::pin(async {
                Ok(Some(Principal {
                    id: "buyer".into(),
                    name: "Buyer".into(),
                    tenant: None,
                    anonymous: false,
                    scopes: vec!["payments:read".into(), "payments:pay".into()],
                }))
            })
        }));
        let mut g = AgentGateway::new(options)?;
        let shop = Arc::new(Shop {
            currency,
            mode,
            seen: AtomicUsize::new(0),
            orders: AtomicUsize::new(0),
            started: Notify::new(),
            ready: Notify::new(),
        });
        let mut provider = SandboxMethod::new(vec![mode.into()]);
        provider.allow_in_production = true;
        let provider = Arc::new(provider);
        let store = Arc::new(Flaky::default());
        let mut engine = PaymentsEngine::new(store.clone(), vec![provider.clone()]);
        if mode == "approval" {
            engine.approvals = Some(Arc::new(ApprovalGate::new(
                store.clone(),
                ApprovalOptions {
                    url: Some(Arc::new(|id| format!("https://shop.example/approve/{id}"))),
                    ..Default::default()
                },
            )?));
        }
        let mut s = AcpSurface::new(Arc::new(engine), shop.clone(), store.clone());
        s.method = Some(Arc::new(move |_| {
            (mode != "unsupported").then(|| "sandbox".to_owned())
        }));
        let now = Arc::new(AtomicI64::new(1_750_000_000_000));
        let reader = now.clone();
        s.now = Arc::new(move || reader.load(Ordering::Relaxed));
        s.session_ttl = Duration::from_secs(30);
        let surface = s.mount(&mut g)?;
        Ok(Self {
            g: Arc::new(g),
            shop,
            surface,
            provider,
            store,
            now,
        })
    }
    async fn op(
        &self,
        path: &str,
        idem: &str,
        data: Value,
    ) -> StoreResult<(u16, HeaderMap, Value)> {
        let req = Request::builder()
            .method("POST")
            .uri(format!("/checkout_sessions{path}"))
            .header("host", "shop.example")
            .header("authorization", "Bearer fixture")
            .header("api-version", ACP_SNAPSHOT)
            .header("idempotency-key", idem)
            .header("content-type", "application/json")
            .body(Body::from(data.to_string()))?;
        let r = self.g.handle(req).await;
        let status = r.status().as_u16();
        let headers = r.headers().clone();
        let v: Value = serde_json::from_slice(&to_bytes(r.into_body(), 2 << 20).await?)?;
        assert!(!v.to_string().contains("local-token"));
        Ok((status, headers, v))
    }
    async fn cart(&self) -> StoreResult<String> {
        let (s, _, v) = self
            .op(
                "",
                "create",
                json!({"line_items":[{"id":"tea","quantity":1}]}),
            )
            .await?;
        assert_eq!(s, 201, "{v}");
        Ok(v["id"].as_str().unwrap().to_owned())
    }
    fn payment() -> Value {
        json!({"buyer":{"first_name":"Jo"},"payment_data":{"handler_id":"demo","instrument":{"credential":{"type":"token","token":"local-token"}}}})
    }
    async fn complete(&self, id: &str, key: &str) -> StoreResult<(u16, HeaderMap, Value)> {
        self.op(&format!("/{id}/complete"), key, Self::payment())
            .await
    }
}

#[tokio::test]
async fn official_token_buyer_currency_and_fulfillment() -> StoreResult<()> {
    for (code, scale) in [("JPY", 0), ("USD", 2), ("KWD", 3), ("CLF", 4)] {
        let e = Example::new("ok", code)?;
        let id = e.cart().await?;
        let path = format!("/{id}");
        for wrong in [
            json!(["unknown"]),
            json!(["digital", "digital"]),
            json!([{"type":"digital","digital":{"option_id":"express"}}]),
            json!([{"type":"shipping","shipping":{"option_id":"express","item_ids":["wrong"]}}]),
        ] {
            let (status, _, _) = e
                .op(
                    &path,
                    "invalid",
                    json!({"selected_fulfillment_options":wrong}),
                )
                .await?;
            assert_eq!(status, 400);
        }
        let (status,_,v)=e.op(&path,"select",json!({"selected_fulfillment_options":[{"type":"shipping","shipping":{"option_id":"express","item_ids":["tea"]}}]})).await?;
        assert_eq!(status, 200, "{v}");
        assert_eq!(
            v["totals"].as_array().unwrap().last().unwrap()["amount"],
            600
        );
        assert_eq!(e.surface.load(&id).await?.unwrap()["revision"], 2);
        let mut conflict = Example::payment();
        conflict["payment_data"]["token"] = "different".into();
        assert_eq!(
            e.op(&format!("/{id}/complete"), "conflict", conflict)
                .await?
                .0,
            400
        );
        let (status, _, v) = e.complete(&id, "complete").await?;
        assert_eq!(status, 200, "{v}");
        assert_eq!(v["buyer"]["first_name"], "Jo");
        let dispatched = e.provider.dispatches();
        assert_eq!(dispatched[0]["amount"]["minor"], 600);
        assert_eq!(dispatched[0]["amount"]["format"]["decimals"], scale);
        assert_eq!(e.shop.orders.load(Ordering::Relaxed), 1);
    }
    assert!(Example::new("ok", "ZZZ").is_err());
    Ok(())
}
#[tokio::test]
async fn cart_and_method_limits_are_checked_before_mutation() -> StoreResult<()> {
    let e = Example::new("unsupported", "USD")?;
    let line = json!({"id":"tea","quantity":1});
    for too_large in [
        json!({"line_items":vec![line.clone();501]}),
        json!({"line_items":[line],"metadata":{"note":"a".repeat(1048300)}}),
    ] {
        let (s, _, v) = e.op("", "oversize", too_large).await?;
        assert_eq!(s, 400, "{v}");
    }
    assert!(e.store.list("acp:session:").await?.is_empty());
    let id = e.cart().await?;
    let (s, _, v) = e.complete(&id, "complete").await?;
    assert_eq!(s, 400);
    assert_eq!(v["code"], "unsupported_handler");
    assert_eq!(e.shop.seen.load(Ordering::Relaxed), 0);
    assert_eq!(e.provider.captures(), 0);
    Ok(())
}
#[tokio::test]
async fn lost_answer_can_reconcile_without_second_dispatch_or_refund_fulfillment() -> StoreResult<()>
{
    for refund in [false, true] {
        let e = Example::new("commit-then-drop", "USD")?;
        let id = e.cart().await?;
        for key in ["first", "second"] {
            let (s, _, v) = e.complete(&id, key).await?;
            assert_eq!(s, 409, "{v}");
            assert!(v.get("operation_id").is_none());
            assert!(
                v["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .contains("operation")
            );
            assert_eq!(e.provider.dispatches().len(), 1);
        }
        let key = e.store.list("operations:op:pay2:").await?.pop().unwrap();
        let operation = key.strip_prefix("operations:op:").unwrap();
        e.surface.engine.reconcile(operation).await?;
        if refund {
            let key = format!("payments:engine:outcome:{operation}");
            let mut result = e.store.get(&key).await?.unwrap();
            result["receipt"]["status"] = "refunded".into();
            e.store.set(&key, result, None).await?;
        }
        let (s, _, v) = e.complete(&id, "third").await?;
        assert_eq!(s, if refund { 409 } else { 200 }, "{v}");
        assert_eq!(e.shop.orders.load(Ordering::Relaxed), usize::from(!refund));
        assert_eq!(e.provider.dispatches().len(), 1);
    }
    Ok(())
}
#[tokio::test]
async fn later_attempt_only_follows_definitive_failure() -> StoreResult<()> {
    let e = Example::new("fail-before", "USD")?;
    let id = e.cart().await?;
    assert_eq!(e.complete(&id, "one").await?.0, 502);
    let (s, _, v) = e.complete(&id, "two").await?;
    assert_eq!(s, 200, "{v}");
    assert_eq!(e.provider.captures(), 1);
    assert_ne!(
        e.provider.dispatches()[0]["idempotencyKey"],
        e.provider.dispatches()[1]["idempotencyKey"]
    );
    let e = Example::new("ok", "USD")?;
    let id = e.cart().await?;
    e.store.once("set", "payments:engine:terms:");
    assert_eq!(e.complete(&id, "one").await?.0, 502);
    e.store.checked();
    assert_eq!(
        e.surface.load(&id).await?.unwrap()["session"]["status"],
        "ready_for_payment"
    );
    assert_eq!(
        e.op(&format!("/{id}/cancel"), "cancel", json!({})).await?.0,
        200
    );
    assert_eq!(e.provider.captures(), 0);
    Ok(())
}
#[tokio::test]
async fn paid_cart_survives_expiry_callback_failure_and_transient_release_error() -> StoreResult<()>
{
    for mode in ["order-failed", "panic"] {
        let e = Example::new(mode, "USD")?;
        let id = e.cart().await?;
        e.store.once("cas", "acp:mutation:");
        let (s, _, v) = e.complete(&id, "checkout").await?;
        assert_eq!(s, 500, "{v}");
        assert!(!v.to_string().contains("details"));
        e.store.checked();
        e.now.fetch_add(60_000, Ordering::Relaxed);
        let (s, _, v) = e.complete(&id, "checkout").await?;
        assert_eq!(s, 200, "{v}");
        assert_eq!(v["status"], "completed");
        assert_eq!(e.provider.dispatches().len(), 1);
    }
    Ok(())
}
#[tokio::test]
async fn disconnect_during_order_releases_lock_and_retains_order() -> StoreResult<()> {
    let e = Example::new("interrupt", "USD")?;
    let id = e.cart().await?;
    let mut f = Box::pin(e.complete(&id, "complete"));
    tokio::select! {
        r=&mut f=>panic!("early {r:?}"),
        w=timeout(Duration::from_secs(3),e.shop.started.notified())=>w?,
    }
    drop(f);
    e.shop.ready.notify_one();
    timeout(Duration::from_secs(3), async {
        loop {
            if e.surface.load(&id).await.unwrap().unwrap()["session"]["status"] == "completed" {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await?;
    assert_eq!(e.complete(&id, "complete").await?.0, 200);
    assert_eq!(e.provider.captures(), 1);
    assert_eq!(e.shop.orders.load(Ordering::Relaxed), 1);
    Ok(())
}
#[tokio::test]
async fn stale_validation_cannot_overwrite_a_cancel_or_dispatch() -> StoreResult<()> {
    let e = Example::new("pause-validation", "USD")?;
    let id = e.cart().await?;
    let mut checkout = Box::pin(e.complete(&id, "slow"));
    tokio::select! {
        res = &mut checkout => panic!("unexpected completion {res:?}"),
        w = timeout(Duration::from_secs(3), e.shop.started.notified()) => w?,
    }
    // Expire the mutation lease without waiting for the next heartbeat.
    e.store.delete(&format!("acp:mutation:{id}")).await?;
    let cancel = e.op(&format!("/{id}/cancel"), "cancel", json!({})).await?;
    assert_eq!(cancel.0, 200, "{cancel:?}");
    e.shop.ready.notify_one();
    assert_eq!(checkout.await?.0, 409);
    let stored = e.surface.load(&id).await?.unwrap();
    assert_eq!(stored["session"]["status"], "canceled");
    assert!(e.provider.dispatches().is_empty());
    assert_eq!(e.shop.orders.load(Ordering::Relaxed), 0);
    Ok(())
}

#[tokio::test]
async fn checkout_snapshot_is_checked_even_if_the_lease_still_matches() -> StoreResult<()> {
    let e = Example::new("pause-validation", "USD")?;
    let id = e.cart().await?;
    let mut checkout = Box::pin(e.complete(&id, "paused"));
    tokio::select! {
        res = &mut checkout => panic!("unexpected completion {res:?}"),
        w = timeout(Duration::from_secs(3), e.shop.started.notified()) => w?,
    }
    let mut updated = e.surface.load(&id).await?.unwrap();
    updated["revision"] = json!(9);
    e.surface.save(&updated).await?;
    e.shop.ready.notify_one();
    assert_eq!(checkout.await?.0, 409);
    assert_eq!(e.surface.load(&id).await?, Some(updated));
    assert!(e.provider.dispatches().is_empty());
    Ok(())
}

#[tokio::test]
async fn checkout_rechecks_leases_after_payment_preparation() -> StoreResult<()> {
    let e = Example::new("capture", "USD")?;
    let id = e.cart().await?;
    e.store.once("pause_read_running", "operations:op:pay2:");
    let mut checkout = Box::pin(e.complete(&id, "first"));
    tokio::select! {
        res = &mut checkout => panic!("unexpected completion {res:?}"),
        w = timeout(Duration::from_secs(3), e.store.paused.notified()) => w?,
    }
    e.store.delete(&format!("acp:mutation:{id}")).await?;
    e.store.resume.notify_one();
    assert_eq!(checkout.await?.0, 409);
    assert!(e.provider.dispatches().is_empty());
    assert_eq!(e.complete(&id, "next").await?.0, 200);
    assert_eq!(e.provider.dispatches().len(), 1);
    assert_eq!(e.shop.orders.load(Ordering::Relaxed), 1);
    Ok(())
}

#[tokio::test]
async fn lost_request_during_redemption_does_not_place_an_order() -> StoreResult<()> {
    let e = Example::new("pause-redemption", "USD")?;
    let id = e.cart().await?;
    let mut checkout = Box::pin(e.complete(&id, "complete"));
    tokio::select! {
        res = &mut checkout => panic!("unexpected completion {res:?}"),
        w = timeout(Duration::from_secs(3), e.shop.started.notified()) => w?,
    }
    let mut removed = false;
    for key in e.store.list("acp:v2:idem:").await? {
        if e.store
            .get(&key)
            .await?
            .is_some_and(|r| r["processing"] == true)
        {
            e.store.delete(&key).await?;
            removed = true;
        }
    }
    assert!(removed);
    e.shop.ready.notify_one();
    assert_eq!(checkout.await?.0, 409);
    assert_eq!(e.provider.dispatches().len(), 1);
    assert_eq!(e.shop.orders.load(Ordering::Relaxed), 0);
    let record = e.surface.load(&id).await?.unwrap();
    assert_eq!(record["session"]["status"], "complete_in_progress");
    assert!(record.get("redemption").is_none());
    Ok(())
}

#[tokio::test]
async fn checkout_lost_acknowledgements_are_verified_before_continuing() -> StoreResult<()> {
    let e = Example::new("capture", "USD")?;
    e.store.once("after_add", "acp:session:");
    let id = e.cart().await?;
    e.store.once("after_cas", "acp:session:");
    assert_eq!(e.complete(&id, "checkout").await?.0, 200);
    e.store.checked();
    assert_eq!(e.provider.dispatches().len(), 1);
    assert_eq!(e.shop.orders.load(Ordering::Relaxed), 1);
    Ok(())
}

#[tokio::test]
async fn pending_approval_uses_location_and_message_only() -> StoreResult<()> {
    let e = Example::new("approval", "USD")?;
    let id = e.cart().await?;
    let (s, h, v) = e.complete(&id, "complete").await?;
    assert_eq!(s, 202, "{v}");
    assert_eq!(v["links"], json!([]));
    assert!(
        v["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains(h["location"].to_str()?)
    );
    Ok(())
}
