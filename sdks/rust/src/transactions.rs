//! One durable claim per merchant purchase and effect across protocols.
//! The host must authorize the exact terms even on a replay.
use crate::{
    gateway::digest,
    state::{SharedStore, StoreResult},
};
use serde::{Deserialize, Serialize};
use std::{fmt, future::Future};

/// Merchant-created identity with a lowercase SHA-256 digest of all approved terms.
#[derive(Clone, Copy)]
pub struct TransactionIntent<'a> {
    pub merchant: &'a str,
    pub purchase_id: &'a str,
    pub effect: &'a str,
    pub subject: &'a str,
    pub terms_hash: &'a str,
}

pub struct TransactionContext {
    pub key: String,
    pub route: String,
}

/// Success carries an opaque reference. A definitive failure or cancellation is terminal.
pub enum TransactionResolution {
    Succeeded(String),
    Failed,
    Cancelled,
    Unknown,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TransactionRecord {
    pub key: String,
    pub binding: String,
    pub route: String,
    pub status: String,
    pub reference: String,
}

impl TransactionRecord {
    fn pending(&self) -> bool {
        matches!(self.status.as_str(), "running" | "unknown")
    }
    fn storage(&self) -> String {
        format!("transactions:v1:{}", self.key)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransactionError {
    Invalid,
    Forbidden,
    Conflict,
    Missing,
    Store,
    Inconsistent,
}
impl fmt::Display for TransactionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Transaction {}",
            match self {
                Self::Invalid => "invalid",
                Self::Forbidden => "forbidden",
                Self::Conflict => "conflict",
                Self::Missing => "missing",
                Self::Store => "store",
                Self::Inconsistent => "inconsistent",
            }
        )
    }
}
impl std::error::Error for TransactionError {}
use TransactionError::{Conflict, Forbidden, Inconsistent, Invalid, Missing, Store};

fn opaque(v: &str) -> bool {
    (1..=256).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_graphic())
}
fn label(v: &str) -> bool {
    (1..=64).contains(&v.len())
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}
fn hash(v: &str) -> bool {
    v.len() == 64
        && v.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Compute the proposed row. Host databases must authorize and insert it atomically if absent.
pub fn transaction_claim(
    intent: TransactionIntent<'_>,
    route: &str,
) -> Result<TransactionRecord, TransactionError> {
    if !opaque(intent.merchant)
        || !opaque(intent.purchase_id)
        || !opaque(intent.subject)
        || !label(intent.effect)
        || !hash(intent.terms_hash)
        || !label(route)
    {
        return Err(Invalid);
    }
    let key = format!(
        "agt1_{}",
        digest(
            &[
                "agentgate/transaction/v1",
                intent.merchant,
                intent.purchase_id,
                intent.effect
            ]
            .join("\n")
        )
    );
    let binding = digest(
        &[
            "agentgate/binding/v1",
            &key,
            intent.subject,
            intent.terms_hash,
        ]
        .join("\n"),
    );
    Ok(TransactionRecord {
        key,
        binding,
        route: route.into(),
        status: "running".into(),
        reference: String::new(),
    })
}

async fn resolve<F, Fut>(action: F, row: &TransactionRecord) -> TransactionRecord
where
    F: FnOnce(TransactionContext) -> Fut,
    Fut: Future<Output = StoreResult<TransactionResolution>>,
{
    let mut next = row.clone();
    next.status = match action(TransactionContext {
        key: row.key.clone(),
        route: row.route.clone(),
    })
    .await
    {
        Ok(TransactionResolution::Succeeded(reference)) if opaque(&reference) => {
            next.reference = reference;
            "succeeded"
        }
        Ok(TransactionResolution::Failed) => "failed",
        Ok(TransactionResolution::Cancelled) => "cancelled",
        _ => "unknown",
    }
    .into();
    next
}

/// Requires shared storage with atomic conditional writes and no eviction.
#[derive(Clone)]
pub struct TransactionJournal {
    store: SharedStore,
}
impl TransactionJournal {
    pub fn new(store: SharedStore) -> Self {
        Self { store }
    }

    async fn read(&self, claim: &TransactionRecord) -> Result<TransactionRecord, TransactionError> {
        let value = self
            .store
            .get(&claim.storage())
            .await
            .map_err(|_| Store)?
            .ok_or(Missing)?;
        if !value.is_object() {
            return Err(Store);
        }
        let row: TransactionRecord = serde_json::from_value(value).map_err(|_| Store)?;
        let valid = match row.status.as_str() {
            "succeeded" => opaque(&row.reference),
            "running" | "unknown" | "cancelled" | "failed" => row.reference.is_empty(),
            _ => false,
        };
        if row.key != claim.key || !hash(&row.binding) || !label(&row.route) || !valid {
            return Err(Store);
        }
        if row.binding != claim.binding {
            return Err(Conflict);
        }
        Ok(row)
    }

    async fn finish(
        &self,
        mut row: TransactionRecord,
        next: TransactionRecord,
    ) -> Result<TransactionRecord, TransactionError> {
        // A live worker and recovery can race. Only two forward edges exist.
        for _ in 0..2 {
            if row.route != next.route {
                return Err(Inconsistent);
            }
            if !row.pending() {
                if !next.pending() && row != next {
                    return Err(Inconsistent);
                }
                return Ok(row);
            }
            if row == next {
                return Ok(row);
            }
            if self
                .store
                .compare_and_set(
                    &row.storage(),
                    &serde_json::json!(row),
                    serde_json::json!(next),
                    None,
                )
                .await
                .map_err(|_| Store)?
            {
                return Ok(next);
            }
            row = self.read(&row).await?;
        }
        if row == next {
            Ok(row)
        } else {
            Err(Inconsistent)
        }
    }

    /// Dispatch only on confirmed insertion. Dropping the future never frees a claim.
    pub async fn execute<F, Fut>(
        &self,
        intent: TransactionIntent<'_>,
        route: &str,
        authorize: impl Future<Output = StoreResult<bool>>,
        dispatch: F,
    ) -> Result<TransactionRecord, TransactionError>
    where
        F: FnOnce(TransactionContext) -> Fut,
        Fut: Future<Output = StoreResult<TransactionResolution>>,
    {
        let row = transaction_claim(intent, route)?;
        if !authorize.await.unwrap_or(false) {
            return Err(Forbidden);
        }
        if !self
            .store
            .add(&row.storage(), serde_json::json!(row), None)
            .await
            .map_err(|_| Store)?
        {
            return self.read(&row).await;
        }
        let next = resolve(dispatch, &row).await;
        self.finish(row, next).await
    }

    /// Read without contacting the provider.
    pub async fn inspect(
        &self,
        intent: TransactionIntent<'_>,
        authorize: impl Future<Output = StoreResult<bool>>,
    ) -> Result<TransactionRecord, TransactionError> {
        let row = transaction_claim(intent, "inspect")?;
        if !authorize.await.unwrap_or(false) {
            return Err(Forbidden);
        }
        self.read(&row).await
    }

    /// Only authoritative evidence may settle a pending claim. Never create an effect in lookup.
    pub async fn recover<F, Fut>(
        &self,
        intent: TransactionIntent<'_>,
        authorize: impl Future<Output = StoreResult<bool>>,
        lookup: F,
    ) -> Result<TransactionRecord, TransactionError>
    where
        F: FnOnce(TransactionContext) -> Fut,
        Fut: Future<Output = StoreResult<TransactionResolution>>,
    {
        let row = self.inspect(intent, authorize).await?;
        if !row.pending() {
            return Ok(row);
        }
        let next = resolve(lookup, &row).await;
        if next.pending() {
            self.read(&row).await
        } else {
            self.finish(row, next).await
        }
    }
}
