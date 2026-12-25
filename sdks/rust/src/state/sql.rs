use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(feature = "state-postgres")]
type Connector = Box<
    dyn Fn() -> futures_util::future::BoxFuture<'static, StoreResult<Arc<tokio_postgres::Client>>>
        + Send
        + Sync,
>;

#[cfg(feature = "state-postgres")]
struct Postgres {
    db: tokio::sync::Mutex<Arc<tokio_postgres::Client>>,
    connector: Option<Connector>,
}
#[cfg(feature = "state-postgres")]
impl Postgres {
    async fn active(&self) -> StoreResult<Arc<tokio_postgres::Client>> {
        let mut db = self.db.lock().await;
        if db.is_closed() {
            let open = self
                .connector
                .as_ref()
                .ok_or("caller-managed PostgreSQL connection lost")?;
            *db = open().await?;
        }
        Ok(db.clone())
    }
}

enum Backend {
    #[cfg(feature = "state-sqlite")]
    Sqlite(Arc<Mutex<rusqlite::Connection>>),
    #[cfg(feature = "state-postgres")]
    Postgres(Postgres),
}

/// SQL-backed state. The table belongs to this store and is created by the
/// constructor. Choose a different table for every independent namespace.
pub struct SqlStateStore {
    db: Backend,
    table: String,
    writes: AtomicUsize,
}

#[cfg(feature = "state-sqlite")]
pub type SqliteStore = SqlStateStore;
#[cfg(feature = "state-postgres")]
pub type PostgresStore = SqlStateStore;

enum Param {
    Text(String),
    Number(Option<i64>),
}
fn text(v: &str) -> Param {
    Param::Text(v.into())
}
fn number(n: i64) -> Param {
    Param::Number(Some(n))
}
fn json(value: Value) -> StoreResult<Param> {
    Ok(Param::Text(serde_json::to_string(&value)?))
}

impl SqlStateStore {
    #[cfg(feature = "state-sqlite")]
    pub async fn sqlite(db: rusqlite::Connection, table: &str) -> StoreResult<Self> {
        Self::init(Backend::Sqlite(Arc::new(Mutex::new(db))), table).await
    }
    /// The caller drives the connection future and chooses the TLS configuration.
    #[cfg(feature = "state-postgres")]
    pub async fn postgres(db: Arc<tokio_postgres::Client>, table: &str) -> StoreResult<Self> {
        Self::init(
            Backend::Postgres(Postgres {
                db: tokio::sync::Mutex::new(db),
                connector: None,
            }),
            table,
        )
        .await
    }
    /// Supply a connection factory that also drives the connection future.
    /// A closed client is replaced once while other workers wait. A write
    /// with an unknown outcome is never repeated at the driver layer.
    #[cfg(feature = "state-postgres")]
    pub async fn postgres_with<F, Fut>(open: F, table: &str) -> StoreResult<Self>
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut:
            std::future::Future<Output = StoreResult<Arc<tokio_postgres::Client>>> + Send + 'static,
    {
        let db = open().await?;
        Self::init(
            Backend::Postgres(Postgres {
                db: tokio::sync::Mutex::new(db),
                connector: Some(Box::new(move || Box::pin(open()))),
            }),
            table,
        )
        .await
    }
    #[cfg(feature = "state-postgres")]
    async fn table_exists(&self) -> StoreResult<bool> {
        let rows = self
            .run(
                "SELECT COALESCE(to_regclass($1)::text,'')",
                vec![text(&self.table)],
            )
            .await?;
        Ok(rows.first().is_some_and(|s| !s.is_empty()))
    }
    async fn init(db: Backend, table: &str) -> StoreResult<Self> {
        if table.is_empty()
            || table.len() > 63
            || !table
                .bytes()
                .enumerate()
                .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || i > 0 && b.is_ascii_digit())
        {
            return Err("invalid state table name".into());
        }
        let store = Self {
            db,
            table: table.to_string(),
            writes: AtomicUsize::new(0),
        };
        #[cfg(feature = "state-postgres")]
        if matches!(store.db, Backend::Postgres(_)) && store.table_exists().await? {
            return Ok(store);
        }
        if let Err(error)=store.run("CREATE TABLE IF NOT EXISTS {t} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)",vec![]).await {
            #[cfg(feature = "state-postgres")]
            if error.downcast_ref::<tokio_postgres::Error>().and_then(|e|e.code()).is_some_and(|c|matches!(c.code(),"23505"|"42P07"|"42710"))
                && store.table_exists().await?{
                return Ok(store);
            }
            return Err(error)
        }
        Ok(store)
    }

    // Parameters are always bound by the driver. The only SQL identifier that
    // comes from configuration is validated above.
    async fn run(&self, sql: &str, params: Vec<Param>) -> StoreResult<Vec<String>> {
        let sql = sql.replace("{t}", &self.table);
        match &self.db {
            #[cfg(feature = "state-postgres")]
            Backend::Postgres(db) => {
                let args: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = params
                    .iter()
                    .map(|v| match v {
                        Param::Text(x) => x as &(dyn tokio_postgres::types::ToSql + Sync),
                        Param::Number(x) => x as &(dyn tokio_postgres::types::ToSql + Sync),
                    })
                    .collect();
                let rows = db.active().await?.query(&sql, &args).await?;
                Ok(rows
                    .iter()
                    .map(|r| r.try_get(0))
                    .collect::<Result<_, _>>()?)
            }
            #[cfg(feature = "state-sqlite")]
            Backend::Sqlite(db) => {
                let db = db.clone();
                tokio::task::spawn_blocking(move || -> StoreResult<_> {
                    let db = db.lock().map_err(|_| "state lock poisoned")?;
                    let mut stmt = db.prepare(&sql.replace('$', "?"))?;
                    let args = params.iter().map(|v| match v {
                        Param::Text(x) => x as &dyn rusqlite::ToSql,
                        Param::Number(x) => x as &dyn rusqlite::ToSql,
                    });
                    let rows = stmt
                        .query_map(rusqlite::params_from_iter(args), |r| r.get::<_, String>(0))?;
                    Ok(rows.collect::<Result<_, _>>()?)
                })
                .await?
            }
        }
    }
    async fn raw(&self, key: &str) -> StoreResult<Option<String>> {
        let now = now_ms();
        let data = self
            .run(
                "SELECT value FROM {t} WHERE key=$1 AND (expires_at IS NULL OR expires_at>$2)",
                vec![text(key), number(now)],
            )
            .await?
            .pop();
        Ok(data)
    }
    /// A bounded physical sweep. Logical expiry is enforced on every read.
    /// The second predicate keeps a concurrent renewal safe.
    pub async fn prune_expired(&self) -> StoreResult<usize> {
        let rows=self.run("DELETE FROM {t} WHERE key IN (SELECT key FROM {t} WHERE expires_at <= $1 LIMIT 128) AND expires_at <= $1 RETURNING key",vec![number(now_ms())]).await?;
        Ok(rows.len())
    }
    async fn sweep(&self) {
        if self.writes.fetch_add(1, Ordering::Relaxed) % 64 == 63 {
            // Cleanup failure must not make a committed mutation look lost.
            let _ = self.prune_expired().await;
        }
    }
}

#[async_trait]
impl StateStore for SqlStateStore {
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
        let now = now_ms();
        for batch in keys.chunks(256) {
            // Preserve both missing rows and duplicate IDs in caller order.
            let placeholders = (0..batch.len())
                .map(|i| format!("({i},CAST(${} AS TEXT))", i + 2))
                .collect::<Vec<_>>()
                .join(",");
            let mut args = vec![number(now)];
            args.extend(batch.iter().map(|k| text(k)));
            let stmt = format!(
                "WITH requested(ord,k) AS (VALUES {placeholders}) SELECT COALESCE(s.value,'') FROM requested LEFT JOIN {{t}} AS s ON s.key=requested.k AND (s.expires_at IS NULL OR s.expires_at>$1) ORDER BY requested.ord"
            );
            for raw in self.run(&stmt, args).await? {
                result.push(if raw.is_empty() {
                    None
                } else {
                    Some(serde_json::from_str(&raw)?)
                });
            }
        }
        Ok(result)
    }
    async fn set(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<()> {
        self.run(
            "INSERT INTO {t} (key,value,expires_at) VALUES ($1,$2,$3)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at",
            vec![
                text(key),
                json(value)?,
                Param::Number(deadline(now_ms(), ttl)?),
            ],
        )
        .await?;
        self.sweep().await;
        Ok(())
    }
    async fn delete(&self, key: &str) -> StoreResult<()> {
        self.run("DELETE FROM {t} WHERE key=$1", vec![text(key)])
            .await?;
        Ok(())
    }
    async fn take(&self, key: &str) -> StoreResult<Option<Value>> {
        let mut rows=self.run("DELETE FROM {t} WHERE key=$1 AND (expires_at IS NULL OR expires_at>$2) RETURNING value",vec![text(key),number(now_ms())]).await?;
        Ok(rows.pop().map(|s| serde_json::from_str(&s)).transpose()?)
    }
    async fn add(&self, key: &str, value: Value, ttl: Option<Duration>) -> StoreResult<bool> {
        let now = now_ms();
        let rows = self
            .run(
                "INSERT INTO {t} (key,value,expires_at) VALUES ($1,$2,$3)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at
            WHERE {t}.expires_at IS NOT NULL AND {t}.expires_at<=$4 RETURNING key",
                vec![
                    text(key),
                    json(value)?,
                    Param::Number(deadline(now, ttl)?),
                    number(now),
                ],
            )
            .await?;
        self.sweep().await;
        Ok(!rows.is_empty())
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
        let now = now_ms();
        let rows = self
            .run(
                "UPDATE {t} SET value=$3,expires_at=COALESCE($5,expires_at)
            WHERE key=$1 AND value=$2 AND (expires_at IS NULL OR expires_at>$4) RETURNING key",
                vec![
                    text(key),
                    Param::Text(old),
                    json(value)?,
                    number(now),
                    Param::Number(deadline(now, ttl)?),
                ],
            )
            .await?;
        self.sweep().await;
        Ok(!rows.is_empty())
    }
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        self.incr_by(key, ttl, 1).await
    }
    async fn incr_by(&self, key: &str, ttl: Option<Duration>, units: u16) -> StoreResult<i64> {
        if units == 0 {
            return Err("counter increment must be positive".into());
        }
        let now = now_ms();
        let mut rows=self.run("INSERT INTO {t} (key,value,expires_at) VALUES ($1,CAST(CAST($4 AS BIGINT) AS TEXT),$3)
            ON CONFLICT(key) DO UPDATE SET
                value=CASE WHEN {t}.expires_at<=$2 THEN excluded.value ELSE CAST(CAST({t}.value AS BIGINT)+$4 AS TEXT) END,
                expires_at=CASE WHEN {t}.expires_at<=$2 THEN excluded.expires_at ELSE {t}.expires_at END
            RETURNING value",vec![text(key),number(now),Param::Number(deadline(now,ttl)?),number(units.into())]).await?;
        self.sweep().await;
        Ok(rows.pop().ok_or("counter was not returned")?.parse()?)
    }
    async fn list(&self, prefix: &str) -> StoreResult<Vec<String>> {
        let condition = match self.db {
            #[cfg(feature = "state-sqlite")]
            Backend::Sqlite(_) => "substr(key,1,length($1))=$1",
            #[cfg(feature = "state-postgres")]
            Backend::Postgres(_) => "starts_with(key,$1)",
        };
        let mut keys=self.run(&format!("SELECT key FROM {{t}} WHERE {condition} AND (expires_at IS NULL OR expires_at>$2)"),vec![text(prefix),number(now_ms())]).await?;
        keys.sort_unstable();
        Ok(keys)
    }
    async fn clear(&self) -> StoreResult<()> {
        self.run("DELETE FROM {t}", vec![]).await?;
        Ok(())
    }
}
