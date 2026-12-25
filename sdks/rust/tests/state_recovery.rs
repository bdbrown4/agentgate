use agentgate_connect::{
    gateway::Principal,
    operations::{BeginOperationInput, OperationJournal},
    state::{MemoryStore, StateStore, StoreResult},
};
use serde_json::json;
use std::sync::Arc;
mod support;

#[tokio::test]
async fn uncertain_claim_readback_and_late_cancel() -> StoreResult<()> {
    let db = Arc::new(support::Flaky::default());
    let journal = OperationJournal::new(db.clone());
    let caller = Principal::guest("one");
    for id in ["before", "during"] {
        journal
            .begin(BeginOperationInput {
                id: Some(id),
                principal: &caller,
                tool: "example",
                args: &json!({}),
                upstream_idempotent: false,
            })
            .await?;
    }
    journal.cancel("before", Some(&caller)).await?;
    assert!(journal.mark_unknown("before", None).await.is_err());
    db.once("after_cas", "operations:op:during");
    let claim = journal.start("during").await?;
    db.checked();
    assert!(claim["claimToken"].is_string());
    assert!(journal.start("during").await.is_err());
    journal.cancel("during", Some(&caller)).await?;
    journal
        .mark_unknown("during", Some("result pending"))
        .await?;
    assert!(!journal.retry("during", Some(&caller), false).await?.allowed);
    journal.reconcile("during", "succeeded", None, None).await?;
    Ok(())
}
async fn ordered_read(db: &dyn StateStore) -> StoreResult<()> {
    db.set("a", json!(false), None).await?;
    db.set("b", json!(null), None).await?;
    let keys: Vec<_> = ["a", "b", "c"]
        .into_iter()
        .cycle()
        .take(403)
        .map(String::from)
        .collect();
    let rows = db.get_many(&keys).await?;
    assert_eq!(rows.len(), keys.len());
    for (id, row) in keys.iter().zip(rows) {
        assert_eq!(
            row,
            match id.as_str() {
                "a" => Some(json!(false)),
                "b" => Some(json!(null)),
                _ => None,
            }
        );
    }
    Ok(())
}
#[tokio::test]
async fn batch_preserves_order_duplicates_and_json_null() -> StoreResult<()> {
    ordered_read(&MemoryStore::new()).await?;
    #[cfg(feature = "state-sqlite")]
    ordered_read(
        &agentgate_connect::state::SqliteStore::sqlite(
            rusqlite::Connection::open_in_memory()?,
            "s",
        )
        .await?,
    )
    .await?;
    Ok(())
}
#[cfg(feature = "state-sqlite")]
mod sql {
    use super::*;
    use agentgate_connect::state::SqliteStore;
    use rusqlite::Connection;
    use std::time::Duration;
    struct File(std::path::PathBuf);
    impl File {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("ag-test-{}.sqlite", uuid::Uuid::new_v4())))
        }
    }
    impl Drop for File {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[tokio::test]
    async fn missing_read_is_read_only_and_idle_records_are_swept() -> StoreResult<()> {
        let path = File::new();
        let mut db = Connection::open(&path.0)?;
        let read = Connection::open(&path.0)?;
        read.busy_timeout(Duration::ZERO)?;
        let store = SqliteStore::sqlite(read, "state").await?;
        db.execute("INSERT INTO state VALUES ('expired','1',0)", [])?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        assert!(store.get("missing").await?.is_none());
        assert!(store.get("expired").await?.is_none());
        tx.rollback()?;
        for _ in 0..64 {
            store.incr("events", None).await?;
        }
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM state WHERE key='expired'", [], |r| {
                r.get::<_, i64>(0)
            })?,
            0
        );
        assert_eq!(store.get("events").await?, Some(json!(64)));
        Ok(())
    }
    #[tokio::test]
    async fn migration_tolerates_damaged_record_but_never_bypasses_downgrade_guard()
    -> StoreResult<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(r#"CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT NOT NULL,expires_at BIGINT);
            INSERT INTO state VALUES ('operations:a','{"id":"a","status":"pending"}',null);
            INSERT INTO state VALUES ('operations:b','{"id":"b","error":"\ud800","status":"failed"}',null);
            INSERT INTO state VALUES ('operations:c','{"id":"c","status":"pending"}',null);"#)?;
        let store = Arc::new(SqliteStore::sqlite(db, "state").await?);
        let journal = OperationJournal::new(store.clone());
        let r = journal.migrate("op", true).await?;
        assert_eq!(r["invalid"], json!(["operations:b"]));
        assert_eq!(r["copied"], 2);
        assert_eq!(r["skipped"], 1);
        store
            .set("operations:op:pay2:example", json!({"invalid":true}), None)
            .await?;
        let r = journal.migrate("legacy", true).await?;
        assert_eq!(r["applied"], false);
        assert_eq!(r["blocked"][0]["state"], "unresolved");
        Ok(())
    }
    #[test]
    fn migration_never_creates_the_typo_path() -> StoreResult<()> {
        let path = File::new();
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_agentgate-doctor-rs"))
            .args([
                "operations-migrate",
                "--store",
                "sqlite",
                "--to",
                "op",
                "--file",
            ])
            .arg(&path.0)
            .output()?;
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("existing SQLite"));
        assert!(!path.0.exists());
        Ok(())
    }
}
