use super::*;

enum Backend {
    #[cfg(feature = "state-sqlite")]
    Sqlite(Arc<Mutex<rusqlite::Connection>>),
    #[cfg(feature = "state-postgres")]
    Postgres(Arc<tokio_postgres::Client>),
}

/// SQL-backed state. The table belongs to this store and is created by the
/// constructor. Choose a different table for every independent namespace.
pub struct SqlStateStore {
    db: Backend,
    table: String,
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
        Self::init(Backend::Postgres(db), table).await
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
        };
        store.run("CREATE TABLE IF NOT EXISTS {t} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)",vec![]).await?;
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
                let rows = db.query(&sql, &args).await?;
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
        if data.is_none() {
            self.run(
                "DELETE FROM {t} WHERE key=$1 AND expires_at IS NOT NULL AND expires_at<=$2",
                vec![text(key), number(now)],
            )
            .await?;
        }
        Ok(data)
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
        Ok(!rows.is_empty())
    }
    async fn incr(&self, key: &str, ttl: Option<Duration>) -> StoreResult<i64> {
        let now = now_ms();
        let mut rows=self.run("INSERT INTO {t} (key,value,expires_at) VALUES ($1,'1',$3)
            ON CONFLICT(key) DO UPDATE SET
                value=CASE WHEN {t}.expires_at<=$2 THEN '1' ELSE CAST(CAST({t}.value AS BIGINT)+1 AS TEXT) END,
                expires_at=CASE WHEN {t}.expires_at<=$2 THEN excluded.expires_at ELSE {t}.expires_at END
            RETURNING value",vec![text(key),number(now),Param::Number(deadline(now,ttl)?)]).await?;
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
