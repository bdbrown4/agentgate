//! All requests are local Axum requests. The optional SQLite store lives in memory.
mod support;
use agentgate_connect::{
    AgentGateway,
    gateway::{ApiKey, Options, RateLimiter},
    standalone::ConnectPlan,
    state::{MemoryStore, SharedStore},
};
use axum::{
    body::Body,
    http::{HeaderValue, Request},
};
use serde_json::json;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use support::Flaky;
use tokio::time::timeout;

fn limited(max: i64, store: Option<SharedStore>) -> Options {
    let mut quota = RateLimiter::new(max, Duration::from_secs(600))
        .unwrap()
        .trust_proxy(true);
    if let Some(db) = store {
        quota = quota.with_store(db);
    }
    Options {
        quota: Some(Arc::new(quota)),
        keys: vec![ApiKey {
            key: "test".into(),
            scopes: vec![],
            name: None,
        }],
        ..Options::site("shop", "https://shop.example")
    }
}
fn batch(n: usize, auth: bool) -> Request<Body> {
    let calls = (0..n)
        .map(|id| {
            json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
        "params":{"name":"local","arguments":{}}})
        })
        .collect::<Vec<_>>();
    let mut r = Request::post("https://shop.example/mcp")
        .header("content-type", "application/json")
        .header("mcp-protocol-version", "2025-03-26");
    if auth {
        r = r.header("authorization", "Bearer test")
    }
    r.body(Body::from(json!(calls).to_string())).unwrap()
}
async fn exercise_batches(store: Option<SharedStore>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let mut g = AgentGateway::new(limited(3, store)).unwrap();
    g.tool(json!({"name":"local","public":true,"description":"Fixture","inputSchema":{"type":"object"}}),
        move |_,_| {
            counter.fetch_add(1,Ordering::SeqCst);
            async{Ok(json!({"complete":true}))}
        }).unwrap();
    let g = Arc::new(g);
    let reply = g.handle(batch(2, false)).await;
    assert_eq!(reply.status(), 200);
    assert_eq!(reply.headers()["x-ratelimit-remaining"], "1");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(g.handle(batch(2, false)).await.status(), 429);
    assert_eq!(g.handle(batch(4, true)).await.status(), 429);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
#[tokio::test]
async fn a_batch_is_admitted_as_one_unit_per_entry_or_no_tool_runs() {
    exercise_batches(None).await;
    exercise_batches(Some(Arc::new(MemoryStore::new()))).await;
    #[cfg(feature = "state-sqlite")]
    exercise_batches(Some(Arc::new(
        agentgate_connect::state::SqliteStore::sqlite(
            rusqlite::Connection::open_in_memory().unwrap(),
            "quota",
        )
        .await
        .unwrap(),
    )))
    .await;
}

fn get(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}
#[tokio::test]
async fn health_skips_shared_state_and_a_stalled_counter_falls_back() {
    let flaky = Arc::new(Flaky::default());
    let g = Arc::new(AgentGateway::new(limited(2, Some(flaky.clone()))).unwrap());
    flaky.once("stall_incr", "rate:");
    let health = timeout(Duration::from_millis(250), g.handle(get("/health")))
        .await
        .unwrap();
    assert_eq!(health.status(), 200);
    assert!(health.headers().get("x-ratelimit-limit").is_none());
    let response = timeout(
        Duration::from_secs(2),
        g.handle(get("/.well-known/ai-catalog.json")),
    )
    .await
    .unwrap();
    flaky.checked();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["x-ratelimit-remaining"], "1");
    flaky.once("incr", "rate:");
    flaky.once("incr", "rate:");
    assert_eq!(
        g.handle(get("/.well-known/ai-catalog.json")).await.status(),
        200
    );
    assert_eq!(
        g.handle(get("/.well-known/ai-catalog.json")).await.status(),
        429
    );
    flaky.checked();
}
#[tokio::test]
async fn malformed_prefix_ports_and_mapped_addresses_cannot_split_the_proxy_quota() {
    let g = Arc::new(AgentGateway::new(limited(2, None)).unwrap());
    for token in [None, Some("Bearer invalid")] {
        let valid = if token.is_none() { 200 } else { 401 };
        for (forwarded, expected) in [
            (b"198.51.100.7:100".as_slice(), valid),
            (b"\x91, [::ffff:198.51.100.7]:101".as_slice(), valid),
            (b"192.0.2.4, 198.51.100.7:888".as_slice(), 429),
            (b"198.51.100.9".as_slice(), valid),
        ] {
            let mut r = get("/.well-known/mcp-server-card.json");
            if let Some(value) = token {
                r.headers_mut()
                    .insert("authorization", HeaderValue::from_static(value));
            }
            r.headers_mut()
                .append("x-forwarded-for", HeaderValue::from_static("203.0.113.1"));
            r.headers_mut().append(
                "x-forwarded-for",
                HeaderValue::from_bytes(forwarded).unwrap(),
            );
            assert_eq!(g.handle(r).await.status(), expected);
        }
    }
}
#[tokio::test]
async fn standalone_proxy_trust_is_an_explicit_boolean() {
    let root = std::env::temp_dir().join(format!("agentgate-quota-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let doc = root.join("stock.json");
    let config = root.join("host.json");
    let local = json!({"openapi":"3.1.0","paths":{"/stock":{"get":{"operationId":"stock"}}}});
    std::fs::write(&doc, local.to_string()).unwrap();
    for (trust, status) in [(json!(true), 200), (json!(false), 429), (json!("yes"), 400)] {
        let settings = json!({
            "version":1,
            "site":{"name":"Fixture","url":"https://shop.example"},
            "rateLimit":{"trustProxy":trust,"max":1},
            "openapi":[{"namespace":"local","url":"https://inventory.example","document":"stock.json",
                        "operations":{"stock":{"public":true}}}]
        });
        std::fs::write(&config, settings.to_string()).unwrap();
        let plan = ConnectPlan::load(&config, false);
        if status == 400 {
            assert!(plan.is_err());
            continue;
        }
        let g = Arc::new(plan.unwrap().gateway().await.unwrap());
        for (ip, expected) in [("192.0.2.10", 200), ("192.0.2.11", status)] {
            let mut r = get("/.well-known/ai-catalog.json");
            r.headers_mut()
                .insert("x-forwarded-for", HeaderValue::from_static(ip));
            assert_eq!(g.handle(r).await.status(), expected);
        }
    }
    std::fs::remove_file(config).unwrap();
    std::fs::remove_file(doc).unwrap();
    std::fs::remove_dir(root).unwrap();
}
