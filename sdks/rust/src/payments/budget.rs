use super::{MAX_MINOR, Money, MoneyFormat, assert_money};
use crate::state::{SharedStore, StoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fmt,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendLimit {
    pub currency: String,
    pub decimals: u8,
    pub per_operation: Option<u64>,
    pub per_window: Option<u64>,
    pub window_seconds: Option<i64>,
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
    pub fn new(store: SharedStore, limits: Vec<SpendLimit>) -> Self {
        Self {
            store,
            limits,
            prefix: "payments:budget:".into(),
            now: Arc::new(now_ms),
            allow_unconfigured_currencies: false,
        }
    }
    fn limit(&self, code: &str) -> StoreResult<Option<&SpendLimit>> {
        let mut it = self.limits.iter().filter(|x| x.currency == code);
        if let Some(l) = it.next() {
            if it.next().is_some()
                || l.decimals > 18
                || l.per_operation.is_some_and(|n| n > MAX_MINOR)
                || l.per_window.is_some_and(|n| n > MAX_MINOR)
                || l.window_seconds
                    .is_some_and(|n| !(1..=9_000_000_000).contains(&n))
            {
                return Err("invalid or duplicate budget".into());
            }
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
        for _ in 0..12 {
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
        }
        limited("Could not record reservation in the live index".into())
    }
    async fn live(&self, code: &str) -> StoreResult<(u64, String)> {
        let span = self.span(code)?;
        let start = stamp((self.now)().div_euclid(span) * span)?;
        let ids = self.index(code, None).await?;
        let mut keep = vec![];
        let mut total = 0u64;
        let mut last = (String::new(), String::new());
        for id in &ids {
            let Some(row) = self.store.get(&self.key(id)).await? else {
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
        if keep.len() != ids.len() {
            self.store
                .compare_and_set(&self.live_key(code), &json!(ids), json!(keep), None)
                .await?;
        }
        Ok((total, last.1))
    }
    fn replay(h: &Hold, row: Value) -> StoreResult<Value> {
        if row["principalId"] != h.principal_id
            || row["operationId"] != h.operation_id
            || assert_money(&row["amount"], false, None)? != h.amount
        {
            return limited(format!(
                "Reservation {} already exists with different terms",
                h.id
            ));
        }
        Ok(row)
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
                    "Amount {} exceeds the per-operation cap {max} {}",
                    h.amount.minor, fmt.code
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
        if let Some(old) = self.store.get(&key).await? {
            return Self::replay(h, old);
        }
        let guard = format!("{key}:lock");
        let won = self
            .store
            .incr(&guard, Some(Duration::from_secs(10)))
            .await?
            == 1;
        let outcome=async {
 if let Some(old)=self.store.get(&key).await?{return Self::replay(h,old)}
 if !won{return limited(format!("Reservation {} is being created by another worker",h.id))}
 let at=(self.now)();
 let entry=json!({"id":h.id,"principalId":h.principal_id,"operationId":h.operation_id,"amount":h.amount,"state":"held",
 "createdAt":stamp(at)?,"expiresAt":stamp(at.checked_add(ttl*1000).ok_or("invalid expiry")?)?});
 self.store.set(&key,entry.clone(),Some(Duration::from_secs(ttl as u64+60))).await?;
 let checked:StoreResult<()>=async{
 self.index(&fmt.code,Some(&h.id)).await?;
 if let Some(cap)=limit.and_then(|x|x.per_window){
 for i in 0..3{
 let (n,latest)=self.live(&fmt.code).await?;
 if n<=cap{break}
 if i==2||latest!=h.id{return limited(format!("Window cap {cap} {} would be exceeded ({n} held)",fmt.code))}
 tokio::time::sleep(Duration::from_millis(10)).await;
 }
 }
 Ok(())
 }.await;
 if let Err(e)=checked{self.release(&h.id).await?;return Err(e)}
 Ok(entry)
 }.await;
        if won {
            self.store.delete(&guard).await?
        }
        outcome
    }
    pub async fn window_total(&self, code: &str) -> StoreResult<u64> {
        Ok(self.live(code).await?.0)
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
        if !matches!(outcome, "settled" | "released") {
            return Err("unknown reservation state".into());
        }
        let key = self.key(id);
        for _ in 0..5 {
            let old = self.store.get(&key).await?.ok_or("reservation missing")?;
            if old["state"] != "held" {
                return Err("reservation already closed".into());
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
