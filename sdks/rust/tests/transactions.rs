use agentgate_connect::{state::MemoryStore, transactions::*};
use std::sync::Arc;
use tokio::sync::oneshot;

fn intent() -> TransactionIntent<'static> {
    TransactionIntent {
        merchant: "shop",
        purchase_id: "purchase",
        effect: "capture",
        subject: "buyer",
        terms_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }
}

#[tokio::test]
async fn cancelled_worker_cannot_open_a_second_attempt() {
    let j = TransactionJournal::new(Arc::new(MemoryStore::new()));
    let old = j.clone();
    let (tx, rx) = oneshot::channel();
    let task = tokio::spawn(async move {
        old.execute(intent(), "mcp", async { Ok(true) }, |context| async {
            tx.send((context.key, context.route)).unwrap();
            std::future::pending().await
        })
        .await
    });
    let (key, route) = rx.await.unwrap();
    task.abort();
    let _ = task.await;
    let row = j
        .execute(intent(), "ucp", async { Ok(true) }, |_| async {
            panic!("double dispatch")
        })
        .await
        .unwrap();
    assert_eq!(row.status, "running");
    let recovered = j
        .recover(intent(), async { Ok(true) }, |ctx| async move {
            assert_eq!((ctx.key, ctx.route), (key, route));
            Ok(TransactionResolution::Succeeded("receipt".into()))
        })
        .await
        .unwrap();
    assert_eq!(recovered.reference, "receipt");
}

#[tokio::test]
async fn terminal_evidence_wins_over_a_stale_worker() {
    let j = TransactionJournal::new(Arc::new(MemoryStore::new()));
    let stale = j
        .execute(intent(), "acp", async { Ok(true) }, |_| async {
            j.recover(intent(), async { Ok(true) }, |_| async {
                Ok(TransactionResolution::Succeeded("receipt".into()))
            })
            .await
            .unwrap();
            Ok(TransactionResolution::Cancelled)
        })
        .await;
    assert_eq!(stale.err(), Some(TransactionError::Inconsistent));
    assert_eq!(
        j.inspect(intent(), async { Ok(true) })
            .await
            .unwrap()
            .reference,
        "receipt"
    );
}
