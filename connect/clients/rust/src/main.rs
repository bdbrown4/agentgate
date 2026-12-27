mod acp;
mod ap2;
mod approval;
mod auth;
mod cancel;
mod federation;
mod governance;
mod guides;
mod host;
mod journal;
mod lifecycle;
mod links;
mod markup;
mod money;
mod mpp;
mod oauth;
mod openapi;
mod payments;
mod plugin;
mod policy;
mod rate;
mod read_only;
mod routing;
mod schema;
mod tasks;
mod traffic;
mod transaction;
mod ucp;
use agentgate_connect::state::{
    MemoryStore, PostgresStore, RedisStore, SharedStore, SqliteStore, StoreResult,
};
use serde_json::{Value, json};
use std::{env, sync::Arc, time::Duration};
use tokio::{
    io::{self, AsyncBufReadExt, BufReader},
    task::JoinSet,
};

fn text<'a>(c: &'a Value, key: &str) -> &'a str {
    c[key].as_str().unwrap_or_default()
}
async fn open(c: &Value) -> StoreResult<SharedStore> {
    let ns = text(c, "namespace");
    Ok(match text(c, "store") {
        "memory" => Arc::new(MemoryStore::new()),
        "redis" => {
            let client = redis::Client::open(env::var("AGENTGATE_TEST_REDIS_URL")?)?;
            Arc::new(RedisStore::connect(client, &format!("{ns}:")).await?)
        }
        "postgres" => Arc::new(
            PostgresStore::postgres_with(
                || async {
                    let (db, connection) = tokio_postgres::connect(
                        &env::var("AGENTGATE_TEST_POSTGRES_URL")?,
                        tokio_postgres::NoTls,
                    )
                    .await?;
                    tokio::spawn(connection);
                    Ok(Arc::new(db))
                },
                ns,
            )
            .await?,
        ),
        "sqlite" => {
            let db = rusqlite::Connection::open(env::var("AGENTGATE_TEST_SQLITE")?)?;
            Arc::new(SqliteStore::sqlite(db, ns).await?)
        }
        _ => return Err("unknown store".into()),
    })
}

async fn execute(store: &SharedStore, c: &Value) -> StoreResult<Value> {
    let key = text(c, "key");
    let ttl = c["ttlMs"].as_u64().map(Duration::from_millis);
    let value = c["value"].clone();
    Ok(match text(c, "op") {
        "journal" => journal::run(store, c).await?,
        "transaction" => transaction::run(store, c).await,
        "contract" => read_only::run(c).await,
        "policy" => policy::run(store, c).await?,
        "approval" => approval::run(store, c).await?,
        "rate" => rate::run(store, c).await?,
        "auth" => auth::run(store, c).await?,
        "oauth" => oauth::run(store, c).await?,
        "tasks" => tasks::run(store, c).await?,
        "markup" => markup::run(store, c).await?,
        "links" => links::run(store, c).await?,
        "traffic" => traffic::run(store, c).await?,
        "guides" => guides::run(store, c).await?,
        "openapi" => openapi::run(store, c).await?,
        "plugin" => plugin::run(store, c).await?,
        "routing" => routing::run(store, c).await?,
        "governance" => governance::run(store, c).await?,
        "federation" => federation::run(store, c).await?,
        "ucp" => ucp::run(store, c).await?,
        "money" => money::run(store, c).await?,
        "payments" => payments::run(store, c).await?,
        "acp" => acp::run(store, c).await?,
        "ap2" => ap2::run(store, c).await?,
        "mpp" => mpp::run(store, c).await?,
        "schema" => schema::run(store, c).await?,
        "lifecycle" => lifecycle::run(store, c).await?,
        "host" => host::run(store, c).await?,
        "cancel" => cancel::run(store, c).await?,
        "set" => {
            store.set(key, value, ttl).await?;
            Value::Null
        }
        "get" => store.get(key).await?.unwrap_or(Value::Null),
        "delete" => {
            store.delete(key).await?;
            Value::Null
        }
        "take" => store.take(key).await?.unwrap_or(Value::Null),
        "add" => json!(store.add(key, value, ttl).await?),
        "compare" => json!(
            store
                .compare_and_set(key, &c["expected"], value, ttl)
                .await?
        ),
        "incr" => json!(store.incr(key, ttl).await?),
        "list" => json!(store.list(key).await?),
        "clear" => {
            store.clear().await?;
            Value::Null
        }
        _ => return Err("unknown operation".into()),
    })
}

async fn command(store: &mut SharedStore, c: Value) -> StoreResult<Value> {
    match text(&c, "op") {
        "open" => {
            *store = open(&c).await?;
            Ok(json!(store.take_is_atomic()))
        }
        "race" => {
            let mut tasks = JoinSet::new();
            for _ in 0..c["count"].as_u64().ok_or("bad count")? {
                let s = store.clone();
                let request = c["request"].clone();
                tasks.spawn(async move { execute(&s, &request).await });
            }
            let mut rows = vec![];
            while let Some(v) = tasks.join_next().await {
                rows.push(v??)
            }
            Ok(Value::Array(rows))
        }
        _ => execute(store, &c).await,
    }
}

#[tokio::main(worker_threads = 4)]
async fn main() -> StoreResult<()> {
    let mut input = BufReader::new(io::stdin()).lines();
    let mut store: SharedStore = Arc::new(MemoryStore::new());
    while let Some(line) = input.next_line().await? {
        let res = command(&mut store, serde_json::from_str(&line)?).await;
        let reply = match res {
            Ok(value) => json!({"result":value}),
            Err(e) => {
                eprintln!("{e:?}");
                json!({"error":"command failed"})
            }
        };
        println!("{reply}");
    }
    Ok(())
}
