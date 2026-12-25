//! Optional regression tests for disposable, loopback-only PostgreSQL and
//! Redis instances. No production URLs, secrets or outside hosts are accepted.
use agentgate_connect::state::{PostgresStore, RedisStore, StateStore, StoreResult};
use serde_json::json;
use std::{
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_postgres::{Client, NoTls};

fn port(name: &str) -> StoreResult<u16> {
    Ok(std::env::var(name)?.parse::<u16>()?)
}

#[tokio::test]
#[ignore = "Requires a disposable Redis port in AGENTGATE_RECOVERY_REDIS_PORT"]
async fn redis_lost_connection_reopens_with_next_command() -> StoreResult<()> {
    let port = port("AGENTGATE_RECOVERY_REDIS_PORT")?;
    let incoming = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let endpoint = incoming.local_addr()?;
    let (accepted, first) = tokio::sync::oneshot::channel();
    let listener = tokio::spawn(async move {
        let transfer = |mut client: TcpStream| async move {
            let mut backend = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
            tokio::io::copy_bidirectional(&mut client, &mut backend).await
        };
        let (client, _) = incoming.accept().await.unwrap();
        accepted.send(tokio::spawn(transfer(client))).unwrap();
        let (client, _) = incoming.accept().await.unwrap();
        transfer(client).await
    });
    let redis = redis::Client::open(format!("redis://{endpoint}/0"))?;
    let store = RedisStore::connect(redis, "fixture:").await?;
    store.set("state", json!("saved"), None).await?;
    assert_eq!(store.get("state").await?, Some(json!("saved")));
    let dropped = first.await?;
    dropped.abort();
    assert!(dropped.await.unwrap_err().is_cancelled());
    timeout(Duration::from_secs(4), async {
        // The interrupted command fails. The next one opens a new socket
        // rather than replaying an uncertain command in the driver.
        assert!(store.get("state").await.is_err());
        assert_eq!(store.get("state").await.unwrap(), Some(json!("saved")));
    })
    .await?;
    store.delete("state").await?;
    drop(store);
    timeout(Duration::from_secs(4), listener).await???;
    Ok(())
}

type Driver = JoinHandle<Result<(), tokio_postgres::Error>>;
async fn open(role: &str) -> StoreResult<(Arc<Client>, Driver)> {
    let (db, driver) = tokio_postgres::Config::new()
        .host("127.0.0.1")
        .port(port("AGENTGATE_RECOVERY_POSTGRES_PORT")?)
        .user(role)
        .dbname("agentgate_fresh")
        .connect(NoTls)
        .await?;
    Ok((Arc::new(db), tokio::spawn(driver)))
}

#[tokio::test]
#[ignore = "Requires disposable PostgreSQL with agentgate_demo and agentgate_reader roles"]
async fn postgres_concurrent_initialization_restricted_reopen_and_disconnect() -> StoreResult<()> {
    let gate = Arc::new(tokio::sync::Barrier::new(8));
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let gate = gate.clone();
        tasks.spawn(async move {
            let (db, _driver) = open("agentgate_demo").await?;
            gate.wait().await;
            PostgresStore::postgres(db, "state_rust").await
        });
    }
    while let Some(result) = timeout(Duration::from_secs(8), tasks.join_next()).await? {
        result??;
    }
    let (admin, _) = open("agentgate_demo").await?;
    admin
        .batch_execute("GRANT SELECT,INSERT,UPDATE,DELETE ON state_rust TO agentgate_reader")
        .await?;
    let (reader, _) = open("agentgate_reader").await?;
    let can_create: bool = reader
        .query_one(
            "SELECT has_schema_privilege(current_user, 'public', 'CREATE')",
            &[],
        )
        .await?
        .get(0);
    assert!(!can_create, "The fixture reader may not have CREATE");
    let connections = Arc::new(Mutex::new(Vec::<Driver>::new()));
    let drivers = connections.clone();
    let store = PostgresStore::postgres_with(
        move || {
            let drivers = drivers.clone();
            async move {
                let (db, driver) = open("agentgate_reader").await?;
                drivers.lock().unwrap().push(driver);
                Ok(db)
            }
        },
        "state_rust",
    )
    .await?;
    store.set("state", json!("saved"), None).await?;
    let first = connections.lock().unwrap().pop().unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    let (a, b) = tokio::join!(store.get("state"), store.get("state"));
    assert_eq!(a?, Some(json!("saved")));
    assert_eq!(b?, Some(json!("saved")));
    assert_eq!(connections.lock().unwrap().len(), 1, "single replacement");
    store.delete("state").await?;
    Ok(())
}
