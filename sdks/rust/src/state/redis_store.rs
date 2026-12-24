use super::*;
use redis::{aio::MultiplexedConnection, cmd};
use std::collections::BTreeSet;

/// Redis 6+ single-node store. The caller owns connection setup and TLS.
/// Each namespace needs its own nonempty, non-overlapping prefix.
pub struct RedisStore {
    db: MultiplexedConnection,
    prefix: String,
}

const TAKE: &str = "local v=redis.call('GET',KEYS[1])
if v then redis.call('DEL',KEYS[1]) end
return v";
const CAS: &str = "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if ARGV[3]=='0' then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
else redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) end
return 1";
const INCR: &str = "local n=redis.call('INCR',KEYS[1])
if n==1 and ARGV[1]~='0' then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end
return n";

impl RedisStore {
    pub fn new(db: MultiplexedConnection, prefix: &str) -> Self {
        Self {
            db,
            prefix: if prefix.is_empty() {
                "agentgate:"
            } else {
                prefix
            }
            .to_owned(),
        }
    }
    fn name(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }
    async fn raw(&self, key: &str) -> StoreResult<Option<String>> {
        Ok(cmd("GET")
            .arg(self.name(key))
            .query_async(&mut self.db.clone())
            .await?)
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
        let result: Option<String> = request.query_async(&mut self.db.clone()).await?;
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
        let mut conn = self.db.clone();
        let mut cursor = 0_u64;
        loop {
            let (next, mut keys): (u64, Vec<String>) = cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(&pattern)
                .arg("COUNT")
                .arg(128)
                .query_async(&mut conn)
                .await?;
            keys.retain(|k| k.starts_with(&base));
            if remove {
                for group in keys.chunks(128) {
                    cmd("DEL").arg(group).query_async::<i64>(&mut conn).await?;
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
    async fn set(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<()> {
        self.write(key, value, ttl, false).await?;
        Ok(())
    }
    async fn delete(&self, key: &str) -> StoreResult<()> {
        cmd("DEL")
            .arg(self.name(key))
            .query_async::<i64>(&mut self.db.clone())
            .await?;
        Ok(())
    }
    async fn take(&self, key: &str) -> StoreResult<Option<Value>> {
        let raw: Option<String> = cmd("EVAL")
            .arg(TAKE)
            .arg(1)
            .arg(self.name(key))
            .query_async(&mut self.db.clone())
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
        let result: i64 = cmd("EVAL")
            .arg(CAS)
            .arg(1)
            .arg(self.name(key))
            .arg(old)
            .arg(serde_json::to_string(&value)?)
            .arg(millis(ttl)?.unwrap_or(0))
            .query_async(&mut self.db.clone())
            .await?;
        Ok(result == 1)
    }
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        Ok(cmd("EVAL")
            .arg(INCR)
            .arg(1)
            .arg(self.name(key))
            .arg(millis(ttl)?.unwrap_or(0))
            .query_async(&mut self.db.clone())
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
