use super::*;

use crate::approval::{SITE, exchange_shared, reviewer};
use agentgate_connect::gateway::{AgentGateway, ApiKey, Options, RateLimiter};
use std::sync::atomic::{AtomicUsize, Ordering};
pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    let mut rate = RateLimiter::new(
        c["max"].as_i64().unwrap(),
        Duration::from_millis(c["windowMs"].as_u64().unwrap()),
    )?
    .trust_proxy(c["trust"] == true);
    if c["local"] != true {
        rate = rate.with_store(s.clone());
    }
    let checked = Arc::new(AtomicUsize::new(0));
    let count = checked.clone();
    let parallel = c["parallel"] == true;
    let g = Arc::new(AgentGateway::new(Options {
        keys: vec![ApiKey {
            key: "static".into(),
            scopes: vec!["*".into()],
            name: None,
        }],
        quota: Some(Arc::new(rate)),
        required: c["required"] == true,
        authenticators: vec![Arc::new(move |k, _| {
            count.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if parallel {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                Ok(match k.as_str() {
                    "renewed" => reviewer("alice"),
                    "alice" | "bob" => reviewer(&k),
                    _ => None,
                })
            })
        })],
        ..Options::site("Quota test", SITE)
    })?);
    let mut replies = Vec::new();
    let mut tasks = JoinSet::new();
    for req in c["requests"].as_array().unwrap() {
        if parallel {
            let (g, req) = (g.clone(), req.clone());
            tasks.spawn(async move { exchange_shared(g, &req).await });
        } else {
            replies.push(exchange_shared(g.clone(), req).await?);
        }
    }
    while let Some(next) = tasks.join_next().await {
        replies.push(next??);
    }
    Ok(json!({"checked":checked.load(Ordering::SeqCst),"replies":replies}))
}
