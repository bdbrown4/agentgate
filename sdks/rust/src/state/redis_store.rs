use super::*;
use redis::{aio::MultiplexedConnection, cmd};
use std::collections::BTreeSet;

/// Redis 6+ single-node store. Prefer `connect` for automatic reconnection.
/// Each namespace needs its own nonempty, non-overlapping prefix.
pub struct RedisStore {
    db: tokio::sync::Mutex<Option<Arc<MultiplexedConnection>>>,
    client: Option<redis::Client>,
    prefix: String,
}

const TAKE: &str = "local v=redis.call('GET',KEYS[1])
if v then redis.call('DEL',KEYS[1]) end
return v";
const CAS: &str = "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if ARGV[3]=='0' then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
else redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) end
return 1";
const INCR: &str = "local n=redis.call('INCRBY',KEYS[1],ARGV[2])
if n==tonumber(ARGV[2]) and ARGV[1]~='0' then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end
return n";

impl RedisStore {
    /// Keep a caller-managed connection. This form cannot reconstruct its
    /// client settings on disconnect. Long-lived gateways should use `connect`.
    pub fn new(db: MultiplexedConnection, prefix: &str) -> Self {
        Self {
            db: tokio::sync::Mutex::new(Some(Arc::new(db))),
            client: None,
            prefix: if prefix.is_empty() {
                "agentgate:"
            } else {
                prefix
            }
            .to_owned(),
        }
    }
    /// Reopen a failed connection on the next call. Never automatically
    /// repeat a command whose original result could have been committed.
    pub async fn connect(client: redis::Client, prefix: &str) -> StoreResult<Self> {
        let mut store = Self::new(client.get_multiplexed_async_connection().await?, prefix);
        store.client = Some(client);
        Ok(store)
    }
    async fn query<T: redis::FromRedisValue>(&self, request: &redis::Cmd) -> StoreResult<T> {
        let db = {
            let mut slot = self.db.lock().await;
            if let Some(db) = slot.as_ref() {
                db.clone()
            } else {
                let client = self
                    .client
                    .as_ref()
                    .ok_or("caller-managed Redis connection lost")?;
                let db = Arc::new(client.get_multiplexed_async_connection().await?);
                *slot = Some(db.clone());
                db
            }
        };
        let result = request.query_async::<T>(&mut (*db).clone()).await;
        if self.client.is_some()
            && result
                .as_ref()
                .is_err_and(|e| e.is_connection_dropped() || e.is_io_error())
        {
            let mut slot = self.db.lock().await;
            if slot.as_ref().is_some_and(|held| Arc::ptr_eq(held, &db)) {
                *slot = None;
            }
        }
        Ok(result?)
    }
    fn name(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }
    async fn raw(&self, key: &str) -> StoreResult<Option<String>> {
        self.query(cmd("GET").arg(self.name(key))).await
    }
    async fn write(
        &self,
        key: &str,
        value: Value,
        ttl: Option<Duration>,
        only_absent: bool,
    ) -> StoreResult<bool> {
        let mut request = cmd("SET");
        request
            .arg(self.name(key))
            .arg(serde_json::to_string(&value)?);
        if only_absent {
            request.arg("NX");
        }
        if let Some(ms) = millis(ttl)? {
            request.arg("PX").arg(ms);
        }
        let result: Option<String> = self.query(&request).await?;
        Ok(result.is_some())
    }
    async fn scan(&self, prefix: &str, remove: bool) -> StoreResult<Vec<String>> {
        let base = self.name(prefix);
        let mut pattern = String::new();
        for c in base.chars() {
            if matches!(c, '\\' | '?' | '*' | '[' | ']') {
                pattern.push('\\');
            }
            pattern.push(c);
        }
        pattern.push('*');
        let mut found = BTreeSet::new();

        let mut cursor = 0_u64;
        loop {
            let (next, mut keys): (u64, Vec<String>) = self
                .query(
                    cmd("SCAN")
                        .arg(cursor)
                        .arg("MATCH")
                        .arg(&pattern)
                        .arg("COUNT")
                        .arg(128),
                )
                .await?;
            keys.retain(|k| k.starts_with(&base));
            if remove {
                for group in keys.chunks(128) {
                    self.query::<i64>(cmd("DEL").arg(group)).await?;
                }
            } else {
                found.extend(keys.into_iter().map(|k| k[self.prefix.len()..].to_owned()));
            }
            cursor = next;
            if cursor == 0 {
                break;
            }
        }
        Ok(found.into_iter().collect())
    }
}
#[async_trait]
impl StateStore for RedisStore {
    fn take_is_atomic(&self) -> bool {
        true
    }
    async fn get(&self, key: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .raw(key)
            .await?
            .map(|s| serde_json::from_str(&s))
            .transpose()?)
    }
    async fn get_many(&self, keys: &[String]) -> StoreResult<Vec<Option<Value>>> {
        let mut result = Vec::with_capacity(keys.len());
        for group in keys.chunks(256) {
            let batch: Vec<Option<String>> = self
                .query(cmd("MGET").arg(group.iter().map(|k| self.name(k)).collect::<Vec<_>>()))
                .await?;
            for value in batch {
                result.push(value.map(|s| serde_json::from_str(&s)).transpose()?);
            }
        }
        Ok(result)
    }
    async fn set(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<()> {
        self.write(key, value, ttl, false).await?;
        Ok(())
    }
    async fn delete(&self, key: &str) -> StoreResult<()> {
        self.query::<i64>(cmd("DEL").arg(self.name(key))).await?;
        Ok(())
    }
    async fn take(&self, key: &str) -> StoreResult<Option<Value>> {
        let raw: Option<String> = self
            .query(cmd("EVAL").arg(TAKE).arg(1).arg(self.name(key)))
            .await?;
        Ok(raw.map(|s| serde_json::from_str(&s)).transpose()?)
    }
    async fn add(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<bool> {
        self.write(key, value, ttl, true).await
    }
    async fn compare_and_set(
        &self,
        key: &str,
        expected: &Value,
        value: Value,
        ttl: Option<Duration>,
    ) -> StoreResult<bool> {
        let Some(old) = self.raw(key).await? else {
            return Ok(false);
        };
        if serde_json::from_str::<Value>(&old)? != *expected {
            return Ok(false);
        }
        let result: i64 = self
            .query(
                cmd("EVAL")
                    .arg(CAS)
                    .arg(1)
                    .arg(self.name(key))
                    .arg(old)
                    .arg(serde_json::to_string(&value)?)
                    .arg(millis(ttl)?.unwrap_or(0)),
            )
            .await?;
        Ok(result == 1)
    }
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        self.incr_by(key, ttl, 1).await
    }
    async fn incr_by(&self, key: &str, ttl: Option<Duration>, units: u16) -> StoreResult<i64> {
        if units == 0 {
            return Err("counter increment must be positive".into());
        }
        Ok(self
            .query(
                cmd("EVAL")
                    .arg(INCR)
                    .arg(1)
                    .arg(self.name(key))
                    .arg(millis(ttl)?.unwrap_or(0))
                    .arg(units),
            )
            .await?)
    }
    async fn list(&self, prefix: &str) -> StoreResult<Vec<String>> {
        self.scan(prefix, false).await
    }
    async fn clear(&self) -> StoreResult<()> {
        self.scan("", true).await?;
        Ok(())
    }
}
