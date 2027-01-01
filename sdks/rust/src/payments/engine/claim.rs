//! Ownership and recovery for a single payment attempt.
use super::{
    Money, OperationJournal, PaymentsEngine, SharedStore, SpendBudget, StoreResult,
    close_reservation, declined, payment_hold, persist, release_markers, terms, uncertain,
};
use crate::payments::BudgetExceededError;
use serde_json::Value;
use std::sync::Arc;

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

pub(super) struct PaymentClaim {
    journal: OperationJournal,
    pub(super) snapshot: Value,
    recovery: Recovery,
}

impl PaymentClaim {
    pub(super) async fn acquire(journal: &OperationJournal, id: &str) -> StoreResult<Self> {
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

    /// Stage the evidence and acquire each resource before consuming a grant.
    /// An early reply ends this request. Only None may proceed to dispatch.
    pub(super) async fn prepare(
        &mut self,
        engine: &PaymentsEngine,
        id: &str,
        record: &Value,
        total: &Money,
    ) -> StoreResult<Option<Value>> {
        if let Err(error) = engine.store.set(&terms(id), record.clone(), None).await {
            self.recover().await?;
            return Err(error);
        }
        let proof = &record["ap2"];
        // Register cleanup before the first consent write. The store might
        // commit a marker even if the task never receives its reply.
        if let Recovery::Requeue { consents, .. } = &mut self.recovery
            && !proof.is_null()
        {
            *consents = Some((engine.store.clone(), PaymentsEngine::consent_keys(proof)?));
        }
        if !engine.claim_consents(&self.snapshot, proof).await? {
            self.finish(
                "failed",
                Some("consent already redeemed by another operation"),
            )
            .await?;
            return Ok(Some(declined(
                "AP2: this signed consent was already redeemed by another payment operation. Present fresh mandates.",
            )));
        }

        if let Some(budget) = &engine.budget {
            match budget.reserve(&payment_hold(&self.snapshot, total)).await {
                Ok(row) => {
                    if row["state"] == "held"
                        && let Recovery::Requeue { held, .. } = &mut self.recovery
                    {
                        *held = Some(budget.clone());
                    }
                }
                Err(error) if error.is::<BudgetExceededError>() => {
                    self.finish("failed", Some(&format!("budget: {error}")))
                        .await?;
                    engine.release_consents(&self.snapshot, proof).await?;
                    return Ok(Some(declined(&format!("Spend limit reached: {error}"))));
                }
                Err(error) => {
                    self.recover().await?;
                    return Err(error);
                }
            }
        }
        // A cancellation can land while the store is reserving spend.
        match self.journal.get(id, None).await {
            Ok(current) if current.as_ref() == Some(&self.snapshot) => Ok(None),
            Ok(_) => {
                self.recover().await?;
                Ok(Some(uncertain(
                    id,
                    "The operation changed before dispatch. Check its status.",
                )))
            }
            Err(error) => {
                self.recover().await?;
                Err(error)
            }
        }
    }

    pub(super) fn mark_dispatched(&mut self) {
        self.recovery = Recovery::MarkUnknown;
    }

    pub(super) async fn finish(&mut self, status: &str, detail: Option<&str>) -> StoreResult<()> {
        persist(|| self.journal.finish_payment(&self.snapshot, status, detail)).await?;
        self.recovery = Recovery::Finished;
        Ok(())
    }

    pub(super) async fn recover(&mut self) -> StoreResult<()> {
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
