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
