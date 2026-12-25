//! Shared state for tokens, tasks, approvals, rate limits and operation journals.
//! SQLite, PostgreSQL and Redis adapters are optional Cargo features.
use async_trait::async_trait;
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BinaryHeap},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[cfg(feature = "state-redis")]
mod redis_store;
#[cfg(feature = "state-redis")]
pub use redis_store::RedisStore;
#[cfg(any(feature = "state-postgres", feature = "state-sqlite"))]
mod sql;
#[cfg(feature = "state-postgres")]
pub use sql::PostgresStore;
#[cfg(feature = "state-sqlite")]
pub use sql::SqliteStore;

pub type StoreResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub type SharedStore = Arc<dyn StateStore>;

/// Every store must provide a single winner for contested claims. Compare
/// and set preserves the current deadline when the new TTL is None.
#[async_trait]
pub trait StateStore: Send + Sync {
    fn take_is_atomic(&self) -> bool;
    async fn get(&self, key: &str) -> StoreResult<Option<Value>>;
    /// Ordered reads. Native backends use bounded batches. Adapters that only
    /// implement single reads remain supported.
    async fn get_many(&self, keys: &[String]) -> StoreResult<Vec<Option<Value>>> {
        let mut values = Vec::with_capacity(keys.len());
        for key in keys {
            values.push(self.get(key).await?);
        }
        Ok(values)
    }
    async fn set(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<()>;
    async fn delete(&self, key: &str) -> StoreResult<()>;
    async fn take(&self, key: &str) -> StoreResult<Option<Value>>;
    async fn add(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<bool>;
    async fn compare_and_set(
        &self,
        key: &str,
        expected: &Value,
        value: Value,
        ttl: Option<Duration>,
    ) -> StoreResult<bool>;
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64>;
    /// Charge a batch before dispatch. Native stores increment once atomically.
    /// Existing third-party stores can fall back to individual increments.
    async fn incr_by(&self, key: &str, ttl: Option<Duration>, units: u16) -> StoreResult<i64> {
        if units == 0 {
            return Err("counter increment must be positive".into());
        }
        let mut n = 0;
        for _ in 0..units {
            n = self.incr(key, ttl).await?;
        }
        Ok(n)
    }
    async fn list(&self, prefix: &str) -> StoreResult<Vec<String>>;
    async fn clear(&self) -> StoreResult<()>;
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn millis(ttl: Option<Duration>) -> StoreResult<Option<i64>> {
    ttl.map(|value| {
        i64::try_from(((value.as_micros() + 500) / 1000).max(1))
            .map_err(|_| "state TTL out of range".into())
    })
    .transpose()
}

fn deadline(now: i64, ttl: Option<Duration>) -> StoreResult<Option<i64>> {
    millis(ttl)?
        .map(|n| {
            now.checked_add(n)
                .ok_or_else(|| "state deadline out of range".into())
        })
        .transpose()
}

struct Entry {
    value: Value,
    until: Option<i64>,
}

#[derive(Default)]
struct Entries {
    data: BTreeMap<String, Entry>,
    heap: BinaryHeap<Reverse<(i64, String)>>,
}

impl Entries {
    fn prune(&mut self, now: i64) -> usize {
        let count = self.data.len();
        while let Some(Reverse((until, _))) = self.heap.peek() {
            if *until > now {
                break;
            }
            let Some(Reverse((until, key))) = self.heap.pop() else {
                break;
            };
            if self.data.get(&key).is_some_and(|v| v.until == Some(until)) {
                self.data.remove(&key);
            }
        }
        count - self.data.len()
    }
    fn put(&mut self, key: &str, value: Value, until: Option<i64>) {
        if let Some(ts) = until
            && self.data.get(key).is_none_or(|item| item.until != until)
        {
            self.heap.push(Reverse((ts, key.to_owned())))
        }
        self.data.insert(key.to_owned(), Entry { value, until });
    }
}

/// A process-local JSON store. Dropping the store cancels its idle sweep.
pub struct MemoryStore {
    entries: Arc<Mutex<Entries>>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    sweep: Option<tokio::task::JoinHandle<()>>,
}

impl Default for MemoryStore {
    fn default() -> Self {
        Self::new()
    }
}
impl Drop for MemoryStore {
    fn drop(&mut self) {
        self.dispose();
    }
}
impl MemoryStore {
    pub fn new() -> Self {
        Self::with_clock(now_ms, Duration::from_secs(60))
    }
    /// Clock returns milliseconds. A zero interval disables idle sweeping.
    pub fn with_clock(clock: impl Fn() -> i64 + Send + Sync + 'static, interval: Duration) -> Self {
        let entries = Arc::new(Mutex::new(Entries::default()));
        let clock = Arc::new(clock);
        let sweep = if !interval.is_zero()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let weak = Arc::downgrade(&entries);
            let tick = clock.clone();
            Some(handle.spawn(async move {
                loop {
                    tokio::time::sleep(interval).await;
                    let Some(entries) = weak.upgrade() else { break };
                    if let Ok(mut values) = entries.lock() {
                        values.prune(tick());
                    }
                }
            }))
        } else {
            None
        };
        Self {
            entries,
            clock,
            sweep,
        }
    }
    pub fn dispose(&mut self) {
        if let Some(task) = self.sweep.take() {
            task.abort();
        }
    }
    pub fn retained_entries(&self) -> usize {
        self.entries.lock().expect("state lock poisoned").data.len()
    }
    pub fn prune(&self) -> usize {
        self.entries
            .lock()
            .expect("state lock poisoned")
            .prune((self.clock)())
    }
    fn edit<T>(&self, f: impl FnOnce(&mut Entries, i64) -> StoreResult<T>) -> StoreResult<T> {
        let mut entries = self.entries.lock().map_err(|_| "state lock poisoned")?;
        let now = (self.clock)();
        entries.prune(now);
        f(&mut entries, now)
    }
}

#[async_trait]
impl StateStore for MemoryStore {
    fn take_is_atomic(&self) -> bool {
        true
    }
    async fn get(&self, key: &str) -> StoreResult<Option<Value>> {
        self.edit(|s, _| Ok(s.data.get(key).map(|e| e.value.clone())))
    }
    async fn get_many(&self, keys: &[String]) -> StoreResult<Vec<Option<Value>>> {
        self.edit(|s, _| {
            Ok(keys
                .iter()
                .map(|k| s.data.get(k).map(|e| e.value.clone()))
                .collect())
        })
    }
    async fn set(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<()> {
        self.edit(|s, now| {
            s.put(key, value, deadline(now, ttl)?);
            Ok(())
        })
    }
    async fn delete(&self, key: &str) -> StoreResult<()> {
        self.edit(|s, _| {
            s.data.remove(key);
            Ok(())
        })
    }
    async fn take(&self, key: &str) -> StoreResult<Option<Value>> {
        self.edit(|s, _| Ok(s.data.remove(key).map(|item| item.value)))
    }
    async fn add(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<bool> {
        self.edit(|s, now| {
            if s.data.contains_key(key) {
                return Ok(false);
            }
            s.put(key, value, deadline(now, ttl)?);
            Ok(true)
        })
    }
    async fn compare_and_set(
        &self,
        key: &str,
        expected: &Value,
        value: Value,
        ttl: Option<Duration>,
    ) -> StoreResult<bool> {
        self.edit(|s, now| {
            let Some(e) = s.data.get(key).filter(|e| e.value == *expected) else {
                return Ok(false);
            };
            let until = deadline(now, ttl)?.or(e.until);
            s.put(key, value, until);
            Ok(true)
        })
    }
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        self.incr_by(key, ttl, 1).await
    }
    async fn incr_by(&self, key: &str, ttl: Option<Duration>, units: u16) -> StoreResult<i64> {
        if units == 0 {
            return Err("counter increment must be positive".into());
        }
        self.edit(|s, now| {
            let (n, until) = match s.data.get(key) {
                Some(entry) => (
                    entry
                        .value
                        .as_i64()
                        .and_then(|n| n.checked_add(i64::from(units)))
                        .ok_or("invalid state counter")?,
                    entry.until,
                ),
                None => (i64::from(units), deadline(now, ttl)?),
            };
            s.put(key, n.into(), until);
            Ok(n)
        })
    }
    async fn list(&self, prefix: &str) -> StoreResult<Vec<String>> {
        self.edit(|s, _| {
            Ok(s.data
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect())
        })
    }
    async fn clear(&self) -> StoreResult<()> {
        self.edit(|s, _| {
            s.data.clear();
            s.heap.clear();
            Ok(())
        })
    }
}
