use super::*;
use agentgate_connect::gateway::{
    AgentGateway, ApiKey, McpAnalytics, Options,
    approval::{ApprovalGate, ApprovalOptions},
    handler,
};
use std::sync::Mutex;
use tokio::sync::Semaphore;
struct Latch {
    trace: Mutex<Vec<&'static str>>,
    stage: String,
    entered: Semaphore,
    release: Semaphore,
}
impl Latch {
    async fn step(&self, phase: &'static str) {
        self.trace.lock().unwrap().push(phase);
        if self.stage == phase {
            self.entered.add_permits(1);
            self.release.acquire().await.unwrap().forget();
        }
    }
}
pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    tokio::time::timeout(Duration::from_secs(5), exercise(s, c)).await?
}
async fn exercise(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    let latch = Arc::new(Latch {
        trace: Mutex::new(Vec::new()),
        stage: text(c, "phase").into(),
        entered: Semaphore::new(0),
        release: Semaphore::new(0),
    });
    let before = latch.clone();
    let after = latch.clone();
    let mut options = Options {
        keys: ["alice", "bob"]
            .into_iter()
            .map(|key| ApiKey {
                key: key.into(),
                name: None,
                scopes: vec!["*".into()],
            })
            .collect(),
        before: Some(handler(move |_, _| {
            let l = before.clone();
            async move {
                l.step("before").await;
                Ok(Value::Null)
            }
        })),
        after: Some(handler(move |_, _| {
            let l = after.clone();
            async move {
                l.step("after").await;
                Ok(Value::Null)
            }
        })),
        ..Options::site("Deadline", approval::SITE)
    };
    if latch.stage == "approval" {
        let saved = latch.clone();
        let settings = ApprovalOptions {
            path: "/review".into(),
            csrf_secret: Some("fixture-only".into()),
            require: vec!["fold".into()],
            channels: vec![(
                "fixture".into(),
                Arc::new(move |_| {
                    let l = saved.clone();
                    Box::pin(async move {
                        l.step("approval").await;
                        Ok(None)
                    })
                }),
            )],
            ..ApprovalOptions::default()
        };
        options.approvals = Some(Arc::new(ApprovalGate::new(s.clone(), settings)?));
    }
    let mut g = AgentGateway::new(options)?;
    let metrics = McpAnalytics::new(Default::default())?;
    g.set_mcp_analytics(metrics.clone());
    let parse = latch.clone();
    let handle = latch.clone();
    g.tool_with_parser(json!({"name":"fold","public":true,"timeoutMs":c["timeout"],"inputSchema":{"type":"object"}}),
       move|input|{let l=parse.clone();async move{l.step("parse").await;Ok(input)}},
       move|_,_|{let l=handle.clone();async move{l.step("run").await;Ok(json!({"content":[{"type":"text","text":"done"}]}))}}
    )?;
    let g = Arc::new(g);
    let mut jobs = vec![];
    for request in c["calls"].as_array().unwrap() {
        let item = request.clone();
        let gateway = g.clone();
        jobs.push(tokio::spawn(async move {
            approval::exchange_shared(gateway, &item).await
        }));
    }
    latch
        .entered
        .acquire_many(jobs.len() as u32)
        .await?
        .forget();
    let ack = if c["cancel"].is_object() {
        approval::exchange_shared(g.clone(), &c["cancel"]).await?["status"].clone()
    } else {
        json!(0)
    };
    if let Some(delay) = c["delay"].as_u64().filter(|n| *n > 0) {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let mut replies = vec![];
    if c["wait"] == true {
        replies.push(jobs.remove(0).await??);
    }
    latch.release.add_permits(jobs.len() + 1);
    for job in jobs {
        replies.push(job.await??)
    }
    Ok(
        json!({"ack":ack,"replies":replies,"counts":metrics.snapshot(),"trace":*latch.trace.lock().unwrap()}),
    )
}
