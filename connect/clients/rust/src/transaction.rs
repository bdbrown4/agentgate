use super::*;
use agentgate_connect::{
    testing::{TransactionContract, TransactionHost, TransactionReply, run_transaction_contract},
    transactions::*,
};
use async_trait::async_trait;
use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering::SeqCst},
};

struct Fixture<'a> {
    c: &'a Value,
    store: &'a SharedStore,
    dispatches: AtomicUsize,
    lookups: AtomicUsize,
    seen: Mutex<Value>,
}

impl Fixture<'_> {
    async fn request(&self, route: &str, step: &str) -> Value {
        let c = self.c;
        let i = &c["intent"];
        let changed = "b".repeat(64);
        let input = TransactionIntent {
            merchant: text(i, "merchant"),
            purchase_id: text(i, "purchaseId"),
            effect: text(i, "effect"),
            subject: text(i, "subject"),
            terms_hash: if step == "altered" {
                &changed
            } else {
                text(i, "termsHash")
            },
        };
        let journal = TransactionJournal::new(self.store.clone());
        let permit =
            async { Ok(c["allow"] != false && (step != "denied" || c["fault"] == "bypass")) };
        let provider = |context: TransactionContext| async move {
            *self.seen.lock().unwrap() = json!({"key":context.key,"route":context.route});
            if step == "recover" {
                self.lookups.fetch_add(1, SeqCst);
            } else {
                self.dispatches
                    .fetch_add(if c["fault"] == "extra" { 2 } else { 1 }, SeqCst);
                tokio::time::sleep(Duration::from_millis(3)).await;
                if c["scenario"] == "recovery" || c["outcome"] == "lost" {
                    return Err("private provider failure".into());
                }
            }
            Ok(match c["outcome"].as_str().unwrap_or(text(c, "scenario")) {
                "cancelled" => TransactionResolution::Cancelled,
                "failed" => TransactionResolution::Failed,
                "unknown" => TransactionResolution::Unknown,
                _ => TransactionResolution::Succeeded("receipt".into()),
            })
        };
        let result = match step {
            "inspect" => journal.inspect(input, permit).await,
            "recover" => journal.recover(input, permit, provider).await,
            _ => journal.execute(input, route, permit, provider).await,
        };
        match result {
            Ok(row) => json!(row),
            Err(e) => json!({"status":e.to_string().trim_start_matches("Transaction ")}),
        }
    }
}

#[async_trait]
impl TransactionHost for Fixture<'_> {
    type Error = &'static str;
    async fn invoke(
        &self,
        route: &str,
        step: &'static str,
    ) -> Result<TransactionReply, Self::Error> {
        let row = self.request(route, step).await;
        if self.c["fault"] == "transport" && step == "retry" {
            return Err("private socket error");
        }
        if self.c["fault"] == "pending" && step == "execute" {
            return Ok(TransactionReply {
                status: "running".into(),
                reference: String::new(),
            });
        }
        Ok(TransactionReply {
            status: text(&row, "status").into(),
            reference: text(&row, "reference").into(),
        })
    }
    async fn observe(&self) -> Result<Value, Self::Error> {
        Ok(json!({"dispatches":self.dispatches.load(SeqCst),"lookups":self.lookups.load(SeqCst)}))
    }
    async fn restart(&self) -> Result<(), Self::Error> {
        // Each request already constructs a fresh worker against the same shared store.
        if self.c["fault"] == "restart" {
            return Err("private startup error");
        }
        Ok(())
    }
}

pub async fn run(store: &SharedStore, c: &Value) -> Value {
    let host = Fixture {
        c,
        store,
        dispatches: AtomicUsize::new(0),
        lookups: AtomicUsize::new(0),
        seen: Mutex::new(Value::Null),
    };
    if c["scenario"].is_null() {
        let result = host.request(text(c, "route"), text(c, "action")).await;
        return json!({"result":result,"dispatches":host.dispatches.load(SeqCst),"lookups":host.lookups.load(SeqCst),"seen":*host.seen.lock().unwrap()});
    }
    let routes = c["routes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect::<Vec<_>>();
    let test = TransactionContract {
        routes: &routes,
        scenario: text(c, "scenario"),
        reference: text(c, "reference"),
        before: c["before"].clone(),
        after: c["after"].clone(),
        uncertain: c.get("uncertain").cloned(),
    };
    match run_transaction_contract(test, &host).await {
        Ok(names) => json!(names),
        Err(e) => json!(e.to_string()),
    }
}
