//! A checkout write must still own its leases and the session snapshot
//! it started from. Heartbeats alone cannot fence a worker that was paused.
use super::{AcpSurface, Lease, field};
use crate::{payments::lease::CheckoutChanged, state::StoreResult};
use serde_json::Value;

pub(super) struct SessionEdit<'a> {
    surface: &'a AcpSurface,
    request: &'a Lease,
    mutation: Option<&'a Lease>,
    saved: Option<Value>,
    pub(super) record: Value,
}

impl<'a> SessionEdit<'a> {
    pub(super) fn create(surface: &'a AcpSurface, request: &'a Lease, record: Value) -> Self {
        Self {
            surface,
            request,
            mutation: None,
            saved: None,
            record,
        }
    }

    pub(super) fn existing(
        surface: &'a AcpSurface,
        request: &'a Lease,
        mutation: &'a Lease,
        record: Value,
    ) -> Self {
        Self {
            surface,
            request,
            mutation: Some(mutation),
            saved: Some(record.clone()),
            record,
        }
    }

    fn id(&self) -> &str {
        field(&self.record["session"], "id")
    }

    async fn check_leases(&self) -> StoreResult<()> {
        self.request.check().await?;
        if let Some(lease) = self.mutation {
            lease.check().await?;
        }
        Ok(())
    }

    // Recheck immediately before a side effect. A store can complete earlier
    // awaits even when the worker was suspended longer than the lease TTL.
    pub(super) async fn check(&self) -> StoreResult<()> {
        if self.surface.load(self.id()).await? != self.saved {
            return Err(CheckoutChanged.into());
        }
        self.check_leases().await
    }

    pub(super) async fn save(&mut self) -> StoreResult<()> {
        let ttl = Some(self.surface.record_ttl(&self.record)?);
        let key = format!("acp:session:{}", self.id());
        let store = &self.surface.store;
        self.check_leases().await?;
        let result = match &self.saved {
            Some(previous) => {
                store
                    .compare_and_set(&key, previous, self.record.clone(), ttl)
                    .await
            }
            None => store.add(&key, self.record.clone(), ttl).await,
        };
        match result {
            Ok(true) => {}
            Ok(false) => return Err(CheckoutChanged.into()),
            Err(error) => {
                // A lost acknowledgement can follow a successful write.
                // Read back the exact row before allowing the next step.
                if store.get(&key).await?.as_ref() != Some(&self.record) {
                    return Err(error);
                }
                self.check_leases().await?;
            }
        }
        self.saved = Some(self.record.clone());
        Ok(())
    }
}
