//! Short, owner-fenced locks for work that must survive across workers.
//! Release never deletes another worker's lease after a delay or expiry.
use crate::state::{SharedStore, StoreResult};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug)]
pub(super) struct CheckoutChanged;

impl std::fmt::Display for CheckoutChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("checkout ownership or record changed")
    }
}

impl std::error::Error for CheckoutChanged {}

pub(super) struct Lease {
    store: SharedStore,
    key: String,
    owner: Value,
    ttl: Duration,
}
impl Lease {
    pub(super) async fn acquire(
        store: SharedStore,
        key: String,
        ttl: Duration,
    ) -> StoreResult<Option<Self>> {
        Self::claim(store, key, json!({}), ttl).await
    }
    pub(super) async fn claim(
        store: SharedStore,
        key: String,
        mut owner: Value,
        ttl: Duration,
    ) -> StoreResult<Option<Self>> {
        owner["owner"] = Uuid::new_v4().to_string().into();
        let result = match store.get(&key).await? {
            None => store.add(&key, owner.clone(), Some(ttl)).await,
            Some(v) if v["status"] == "released" || v["active"] == false => {
                store
                    .compare_and_set(&key, &v, owner.clone(), Some(ttl))
                    .await
            }
            _ => return Ok(None),
        };
        // A lost reply need not turn a successful write into a contention
        // error, but never proceed under a lease we cannot prove we own.
        if !matches!(result, Ok(true)) && store.get(&key).await?.as_ref() != Some(&owner) {
            result?;
            return Ok(None);
        }
        Ok(Some(Self {
            store,
            key,
            owner,
            ttl,
        }))
    }
    pub(super) async fn check(&self) -> StoreResult<()> {
        if self.store.get(&self.key).await?.as_ref() != Some(&self.owner) {
            return Err(CheckoutChanged.into());
        }
        Ok(())
    }

    pub(super) async fn renew(&self) -> StoreResult<bool> {
        self.store
            .compare_and_set(&self.key, &self.owner, self.owner.clone(), Some(self.ttl))
            .await
    }
    /// Keep the lease alive while awaiting merchant callbacks. A stale
    /// holder cannot continue a mutation once another worker takes over.
    pub(super) async fn guard<T>(
        &self,
        work: impl Future<Output = StoreResult<T>>,
    ) -> StoreResult<T> {
        tokio::pin!(work);
        loop {
            tokio::select! {
                biased;
                _=tokio::time::sleep(self.ttl/3)=>{
                    let mut renewed=self.renew().await;
                    for _ in 0..2{
                        if renewed.is_ok(){break;}
                        renewed=self.renew().await;
                    }
                    if !renewed?{return Err(CheckoutChanged.into())}
                }
                v=&mut work=>return v
            }
        }
    }
    pub(super) async fn commit(&self, value: Value, ttl: Duration) -> StoreResult<()> {
        let won = self
            .store
            .compare_and_set(&self.key, &self.owner, value.clone(), Some(ttl))
            .await;
        if !matches!(won, Ok(true)) && self.store.get(&self.key).await?.as_ref() != Some(&value) {
            return Err("checkout idempotency lease expired".into());
        }
        Ok(())
    }
    pub(super) async fn release(&self) {
        for _ in 0..3 {
            if self
                .store
                .compare_and_set(
                    &self.key,
                    &self.owner,
                    json!({"status":"released"}),
                    Some(Duration::from_secs(1)),
                )
                .await
                .is_ok()
            {
                break;
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::MemoryStore;
    use std::sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    };

    #[tokio::test]
    async fn expired_owner_cannot_renew_or_unlock_replacement() -> StoreResult<()> {
        let now = Arc::new(AtomicI64::new(0));
        let clock = now.clone();
        let store = Arc::new(MemoryStore::with_clock(
            move || clock.load(Ordering::Relaxed),
            Duration::from_secs(60),
        ));
        let claim = || Lease::acquire(store.clone(), "example".into(), Duration::from_secs(1));
        let old = claim().await?.unwrap();
        now.store(1001, Ordering::Relaxed);
        let current = claim().await?.unwrap();
        assert!(!old.renew().await?);
        old.release().await;
        assert!(current.renew().await?);
        assert!(claim().await?.is_none());
        current.release().await;
        assert!(claim().await?.is_some());
        Ok(())
    }
}
