use super::{MAX_MINOR, Money, MoneyFormat, assert_money, lease::Lease};
use crate::state::{SharedStore, StoreResult};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fmt,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, sleep};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpendLimit {
    pub currency: String,
    pub decimals: u8,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub per_operation: Option<u64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub per_window: Option<u64>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub window_seconds: Option<i64>,
}

// An omitted limit is intentional. Explicit null is ambiguous across SDKs, so
// decode any supplied field as an integer before wrapping it in Some.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hold {
    pub id: String,
    pub principal_id: String,
    pub operation_id: String,
    pub amount: Money,
    pub ttl_seconds: Option<i64>,
}
#[derive(Debug)]
pub struct BudgetExceededError(pub String);
impl fmt::Display for BudgetExceededError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for BudgetExceededError {}

/// Repeated cleanup can safely skip an inactive reservation. The same text
/// in a storage error conveys no information about the state of the hold.
#[derive(Debug)]
pub(super) enum InactiveReservation {
    Missing,
    Closed,
}

impl fmt::Display for InactiveReservation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Missing => "reservation missing",
            Self::Closed => "reservation already closed",
        })
    }
}
impl std::error::Error for InactiveReservation {}

fn limited<T>(message: String) -> StoreResult<T> {
    Err(BudgetExceededError(message).into())
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub(super) fn stamp(ms: i64) -> StoreResult<String> {
    Ok(chrono::DateTime::from_timestamp_millis(ms)
        .ok_or("invalid clock")?
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// Shared, per-currency accounting. Only a held reservation may transition to settled or released.
#[derive(Clone)]
pub struct SpendBudget {
    pub store: SharedStore,
    pub limits: Vec<SpendLimit>,
    pub prefix: String,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub allow_unconfigured_currencies: bool,
}
impl SpendBudget {
    /// Check all currency rules before installing the budget on a gateway.
    /// No state reads, reservations or provider calls are performed.
    pub fn try_new(store: SharedStore, limits: Vec<SpendLimit>) -> StoreResult<Self> {
        let budget = Self::new(store, limits);
        budget.validate_limits()?;
        Ok(budget)
    }

    /// Construct a budget checked when used. Prefer `try_new` for configuration.
    pub fn new(store: SharedStore, limits: Vec<SpendLimit>) -> Self {
        Self {
            store,
            limits,
            prefix: "payments:budget:".into(),
            now: Arc::new(now_ms),
            allow_unconfigured_currencies: false,
        }
    }
    fn validate_limits(&self) -> StoreResult<()> {
        let mut seen = HashSet::with_capacity(self.limits.len());
        for l in &self.limits {
            MoneyFormat::new(&l.currency, l.decimals, None)?;
            if !seen.insert(l.currency.as_str())
                || l.per_operation.is_some_and(|n| n > MAX_MINOR)
                || l.per_window.is_some_and(|n| n > MAX_MINOR)
                || l.window_seconds
                    .is_some_and(|n| !(1..=9_000_000_000).contains(&n))
            {
                return Err("invalid or duplicate budget".into());
            }
        }
        Ok(())
    }

    fn limit(&self, code: &str) -> StoreResult<Option<&SpendLimit>> {
        // Keep lazy construction and later edits to the public limits checked.
        self.validate_limits()?;
        if let Some(l) = self.limits.iter().find(|x| x.currency == code) {
            return Ok(Some(l));
        }
        if !self.limits.is_empty() && !self.allow_unconfigured_currencies {
            return limited(format!(
                "No budget is configured for {code}; add a limit or set allowUnconfiguredCurrencies"
            ));
        }
        Ok(None)
    }
    fn span(&self, code: &str) -> StoreResult<i64> {
        Ok(self
            .limit(code)?
            .and_then(|l| l.window_seconds)
            .unwrap_or(86400)
            * 1000)
    }
    fn key(&self, id: &str) -> String {
        format!("{}reservation:{id}", self.prefix)
    }
    fn live_key(&self, code: &str) -> String {
        format!("{}live:{code}", self.prefix)
    }
    async fn index(&self, code: &str, id: Option<&str>) -> StoreResult<Vec<String>> {
        let key = self.live_key(code);
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let old = self.store.get(&key).await?;
            let mut ids: Vec<String> = if let Some(prior) = &old {
                let rows: Vec<String> = serde_json::from_value(prior.clone())?;
                if id.is_none_or(|v| rows.iter().any(|s| s == v)) {
                    return Ok(rows);
                }
                rows
            } else {
                let head = self.key("");
                self.store
                    .list(&head)
                    .await?
                    .into_iter()
                    .filter(|k| !k.ends_with(":lock"))
                    .map(|k| k[head.len()..].to_owned())
                    .collect()
            };
            if let Some(x) = id
                && !ids.iter().any(|s| s == x)
            {
                ids.push(x.to_owned())
            }
            let won = if let Some(expected) = &old {
                self.store
                    .compare_and_set(&key, expected, json!(ids), None)
                    .await?
            } else {
                self.store.add(&key, json!(ids), None).await?
            };
            if won {
                return Ok(ids);
            }
            if Instant::now() >= deadline {
                return Err("budget index is busy, retry this operation".into());
            }
            sleep(Duration::from_millis(
                1 + (uuid::Uuid::new_v4().as_bytes()[0] as u64 % 12),
            ))
            .await;
        }
    }
    async fn live(&self, code: &str, required: Option<&str>) -> StoreResult<(u64, String)> {
        let span = self.span(code)?;
        let start = stamp((self.now)().div_euclid(span) * span)?;
        let indexed = self.limit(code)?.is_some_and(|l| l.per_window.is_some());
        let ids = if indexed {
            self.index(code, None).await?
        } else {
            // A one-off total without a window must not create or consult an
            // ever-growing index for per-operation-only configurations.
            let head = self.key("");
            self.store
                .list(&head)
                .await?
                .into_iter()
                .filter_map(|k| {
                    (!k.ends_with(":lock"))
                        .then(|| k.strip_prefix(&head).map(String::from))
                        .flatten()
                })
                .collect()
        };
        let mut keep = vec![];
        let mut total = 0u64;
        let mut last = (String::new(), String::new());
        for batch in ids.chunks(256) {
            let keys: Vec<_> = batch.iter().map(|id| self.key(id)).collect();
            let rows = self.store.get_many(&keys).await?;
            if rows.len() != batch.len() {
                return Err("state store returned incomplete reservation batch".into());
            }
            for (id, row) in batch.iter().zip(rows) {
                let Some(row) = row else {
                    continue;
                };
                if row["state"] == "released"
                    || row["amount"]["format"]["code"] != code
                    || row["state"] == "settled"
                        && row["settledAt"]
                            .as_str()
                            .is_some_and(|ts| ts < start.as_str())
                {
                    continue;
                }
                total = total
                    .checked_add(assert_money(&row["amount"], false, None)?.minor)
                    .ok_or("spend exceeds integer range")?;
                let created = row["createdAt"].as_str().ok_or("missing hold date")?;
                if (created, id.as_str()) > (last.0.as_str(), last.1.as_str()) {
                    last = (created.to_owned(), id.to_owned())
                }
                keep.push(id);
            }
        }
        if required.is_some_and(|id| !keep.iter().any(|k| k.as_str() == id)) {
            return Err("reservation missing from live budget index".into());
        }
        if indexed && keep.len() != ids.len() {
            self.store
                .compare_and_set(&self.live_key(code), &json!(ids), json!(keep), None)
                .await?;
        }
        Ok((total, last.1))
    }
    fn verify_terms(h: &Hold, row: &Value) -> StoreResult<()> {
        if row["id"] != h.id
            || row["principalId"] != h.principal_id
            || row["operationId"] != h.operation_id
            || assert_money(&row["amount"], false, None)? != h.amount
        {
            return limited(format!(
                "Reservation {} already exists with different terms",
                h.id
            ));
        }
        Ok(())
    }

    pub async fn reserve(&self, h: &Hold) -> StoreResult<Value> {
        h.amount.validate(false, None)?;
        let fmt = &h.amount.format;
        let limit = self.limit(&fmt.code)?;
        if let Some(l) = limit {
            if l.decimals != fmt.decimals {
                return limited(format!(
                    "Budget for {} is configured with {} decimals, amount has {}",
                    fmt.code, l.decimals, fmt.decimals
                ));
            }
            if let Some(max) = l.per_operation
                && h.amount.minor > max
            {
                return limited(format!(
                    "Amount {} exceeds the per-operation cap {}",
                    h.amount,
                    Money::new(max, fmt.clone())?
                ));
            }
        }
        let ttl = h.ttl_seconds.unwrap_or(900);
        if h.id.is_empty()
            || h.principal_id.is_empty()
            || h.operation_id.is_empty()
            || !(1..=9_000_000_000).contains(&ttl)
        {
            return Err("invalid budget reservation".into());
        }
        let key = self.key(&h.id);
        let lease = Lease::acquire(
            self.store.clone(),
            format!("{key}:lock"),
            Duration::from_secs(10),
        )
        .await?
        .ok_or("budget reservation is busy, retry this operation")?;
        let result = self
            .reserve_locked(h, &key, &lease, ttl, limit.and_then(|l| l.per_window))
            .await;
        lease.release().await;
        result
    }

    async fn reserve_locked(
        &self,
        hold: &Hold,
        key: &str,
        lease: &Lease,
        ttl: i64,
        window_cap: Option<u64>,
    ) -> StoreResult<Value> {
        let old = self.store.get(key).await?;
        if let Some(row) = &old {
            Self::verify_terms(hold, row)?;
            match row["state"].as_str() {
                Some("held" | "released") => {}
                Some("settled") => return Ok(row.clone()),
                _ => return Err("invalid reservation state".into()),
            }
        }
        if !lease.renew().await? {
            return Err("budget reservation lease lost".into());
        }

        let entry = self.hold_entry(hold, old.as_ref(), ttl)?;
        let duration = Some(Duration::from_secs(ttl as u64 + 60));
        let saved = match old {
            Some(prior) if prior == entry => true,
            Some(prior) => {
                self.store
                    .compare_and_set(key, &prior, entry.clone(), duration)
                    .await?
            }
            None => self.store.add(key, entry.clone(), duration).await?,
        };
        if !saved {
            return Err("budget reservation changed concurrently".into());
        }

        // A crash can leave a hold recorded before it was indexed. Even an
        // unchanged replay must finish admission against the whole window.
        if let Some(cap) = window_cap {
            self.check_window(hold, key, lease, &entry, cap).await?;
        }
        if !lease.renew().await? || self.store.get(key).await?.as_ref() != Some(&entry) {
            return Err("budget reservation lease lost".into());
        }
        Ok(entry)
    }

    fn hold_entry(&self, hold: &Hold, previous: Option<&Value>, ttl: i64) -> StoreResult<Value> {
        let now = (self.now)();
        let expires = stamp(now.checked_add(ttl * 1000).ok_or("invalid expiry")?)?;
        if let Some(row) = previous.filter(|row| row["state"] == "held") {
            // A replay never extends the lifetime of an unexpired hold.
            let mut entry = row.clone();
            let expired = row["expiresAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .is_none_or(|date| date.timestamp_millis() <= now);
            if expired {
                entry["expiresAt"] = expires.into();
            }
            return Ok(entry);
        }
        Ok(json!({
            "id": hold.id,
            "principalId": hold.principal_id,
            "operationId": hold.operation_id,
            "amount": hold.amount,
            "state": "held",
            "createdAt": stamp(now)?,
            "expiresAt": expires,
        }))
    }

    async fn check_window(
        &self,
        hold: &Hold,
        key: &str,
        lease: &Lease,
        entry: &Value,
        cap: u64,
    ) -> StoreResult<()> {
        let format = &hold.amount.format;
        self.index(&format.code, Some(&hold.id)).await?;
        let mut retries_left = 2;
        loop {
            let (total, latest) = self.live(&format.code, Some(&hold.id)).await?;
            if total <= cap {
                return Ok(());
            }
            // Older contenders yield to the latest one. Only that contender
            // waits for their releases before it decides the window is full.
            if retries_left > 0 && latest == hold.id {
                retries_left -= 1;
                sleep(Duration::from_millis(10)).await;
                continue;
            }
            if !lease.renew().await? {
                return Err("budget reservation lease lost".into());
            }
            let mut released = entry.clone();
            released["state"] = "released".into();
            let ttl = Some(Duration::from_secs(60));
            if !self
                .store
                .compare_and_set(key, entry, released, ttl)
                .await?
            {
                return Err("budget reservation changed concurrently".into());
            }
            let cap = Money::new(cap, format.clone())?;
            let held = Money {
                minor: total,
                format: format.clone(),
            };
            return limited(format!("Window cap {cap} would be exceeded ({held} held)"));
        }
    }

    pub async fn window_total(&self, code: &str) -> StoreResult<u64> {
        Ok(self.live(code, None).await?.0)
    }
    pub async fn remaining(&self, code: &str) -> StoreResult<Option<Money>> {
        let Some(l) = self.limit(code)? else {
            return Ok(None);
        };
        let Some(cap) = l.per_window else {
            return Ok(None);
        };
        Ok(Some(Money::new(
            cap.saturating_sub(self.window_total(code).await?),
            MoneyFormat::new(code, l.decimals, None)?,
        )?))
    }
    pub async fn reconcile(&self, id: &str, outcome: &str) -> StoreResult<Value> {
        self.transition(id, outcome, None).await
    }

    pub(super) async fn release_interrupted(&self, hold: &Hold) -> StoreResult<()> {
        match self.transition(&hold.id, "released", Some(hold)).await {
            Ok(_) => Ok(()),
            Err(e) if e.is::<InactiveReservation>() || e.is::<BudgetExceededError>() => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn transition(
        &self,
        id: &str,
        outcome: &str,
        expected: Option<&Hold>,
    ) -> StoreResult<Value> {
        if !matches!(outcome, "settled" | "released") {
            return Err("unknown reservation state".into());
        }
        let key = self.key(id);
        for _ in 0..5 {
            let old = self
                .store
                .get(&key)
                .await?
                .ok_or(InactiveReservation::Missing)?;
            if old["state"] != "held" {
                return Err(InactiveReservation::Closed.into());
            }
            if let Some(hold) = expected {
                Self::verify_terms(hold, &old)?;
            }
            let mut next = old.clone();
            next["state"] = outcome.into();
            let mut ttl = None;
            if outcome == "settled" {
                let now = (self.now)();
                let span = self.span(&assert_money(&old["amount"], false, None)?.format.code)?;
                next["settledAt"] = stamp(now)?.into();
                ttl = Some(Duration::from_secs(
                    ((span - now.rem_euclid(span) + 999) / 1000 + 60) as u64,
                ));
            }
            if self
                .store
                .compare_and_set(&key, &old, next.clone(), ttl)
                .await?
            {
                return Ok(next);
            }
        }
        Err("reservation changed concurrently".into())
    }
    /// A captured payment is a fact, even if its provisional reservation
    /// expired. Repair a missing or released row from trusted journal terms.
    pub(super) async fn settle_known(&self, h: &Hold) -> StoreResult<()> {
        let key = self.key(&h.id);
        let code = &h.amount.format.code;
        let end = self.span(code)?;
        for _ in 0..8 {
            let old = self.store.get(&key).await?;
            if let Some(r) = old.as_ref() {
                Self::verify_terms(h, r)?;
                if r["state"] == "settled" {
                    if self.limit(code)?.is_some_and(|l| l.per_window.is_some()) {
                        self.index(code, Some(&h.id)).await?;
                    }
                    return Ok(());
                }
            }
            let now = (self.now)();
            let when = stamp(now)?;
            let mut next = old.clone().unwrap_or_else(|| {
                json!({
                    "id":h.id,"principalId":h.principal_id,"operationId":h.operation_id,
                    "amount":h.amount,"createdAt":when,"expiresAt":when
                })
            });
            next["state"] = "settled".into();
            next["settledAt"] = when.into();
            let ttl = Some(Duration::from_secs(
                ((end - now.rem_euclid(end) + 999) / 1000 + 60) as u64,
            ));
            let saved = match old {
                Some(prior) => self.store.compare_and_set(&key, &prior, next, ttl).await?,
                None => self.store.add(&key, next, ttl).await?,
            };
            if saved {
                if self.limit(code)?.is_some_and(|l| l.per_window.is_some()) {
                    self.index(code, Some(&h.id)).await?;
                }
                return Ok(());
            }
        }
        Err("budget settlement changed concurrently".into())
    }
    pub async fn release(&self, id: &str) -> StoreResult<Value> {
        self.reconcile(id, "released").await
    }
    pub async fn settle(&self, id: &str) -> StoreResult<Value> {
        self.reconcile(id, "settled").await
    }
    pub fn total(amounts: &[Money]) -> StoreResult<Option<Money>> {
        let Some((first, rest)) = amounts.split_first() else {
            return Ok(None);
        };
        first.validate(true, None)?;
        rest.iter()
            .try_fold(first.clone(), |a, b| a.checked_add(b))
            .map(Some)
    }
}
