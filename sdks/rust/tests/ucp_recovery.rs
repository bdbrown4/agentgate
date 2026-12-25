//! Public UCP adapters with a pinned in-memory merchant. No listener, keys or external effects.
use agentgate_connect::gateway::ucp::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{sync::Notify, time::timeout};

const PROFILE: &str = "https://assistant.example/.well-known/ucp";
const KEY: &str = "8b7adfe0-5098-4fc6-aa51-9618c9f70461";
const SITE: &str = "http://localhost:4291";

fn gateway(cart: UcpHandler, journal: UcpJournal, products: Value) -> UcpGateway {
    let schema: Value =
        serde_json::from_str(include_str!("../src/gateway/ucp.schema.json")).unwrap();
    let mut platform = schema["profile"].clone();
    platform["payment_handlers"] = json!({});
    UcpGateway::new(UcpOptions {
        site: SITE.into(),
        platforms: json!({(PROFILE):{"ucp":platform}}),
        catalog: Some(Arc::new(move |_, _| {
            let values = products.clone();
            Box::pin(async move { Ok(values) })
        })),
        commerce: Some(UcpCommerce {
            authorize: Some(Arc::new(|_| Box::pin(async { Ok(Some("user".into())) }))),
            execute_once: Some(journal),
            cart: Some(UcpResource {
                create: Some(cart),
                ..Default::default()
            }),
            ..Default::default()
        }),
        ..Default::default()
    })
    .unwrap()
}

fn handoff(link: &str) -> Value {
    let totals = json!([{"type":"total","amount":1200}]);
    json!({"id":"basket","currency":"USD",
        "line_items":[{"id":"one","item":{"id":"loaf","title":"Sourdough","price":600},
                       "quantity":2,"totals":totals}],
        "totals":totals,"continue_url":link})
}
fn simple(link: &str, products: Value) -> UcpGateway {
    let data = handoff(link);
    gateway(
        Arc::new(move |_| {
            let data = data.clone();
            Box::pin(async move { Ok(data) })
        }),
        Arc::new(|_, run| run()),
        products,
    )
}
fn request(path: &str, data: Value) -> Request<Body> {
    Request::post(format!("{SITE}/ucp/{path}"))
        .header("accept", "application/json")
        .header("content-type", "application/json")
        .header("request-id", KEY)
        .header("idempotency-key", KEY)
        .header("ucp-agent", format!(r#"profile="{PROFILE}""#))
        .body(Body::from(data.to_string()))
        .unwrap()
}
fn create(mcp: bool) -> Request<Body> {
    let cart = json!({"line_items":[{"item":{"id":"loaf"},"quantity":2}]});
    if mcp {
        request(
            "mcp",
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name":"create_cart","arguments":{"cart":cart,"meta":{"ucp-agent":{"profile":PROFILE},"idempotency-key":KEY}}
            }}),
        )
    } else {
        request("carts", cart)
    }
}
async fn reply(g: &UcpGateway, req: Request<Body>) -> (u16, Value) {
    let r = g.handle(req).await;
    (
        r.status().as_u16(),
        serde_json::from_slice(&to_bytes(r.into_body(), 1 << 20).await.unwrap()).unwrap(),
    )
}

#[tokio::test]
async fn disconnect_keeps_authorized_write_and_journal_alive_for_both_transports() {
    for mcp in [false, true] {
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let committed = Arc::new(Notify::new());
        let merchant: UcpHandler = {
            let (started, release) = (started.clone(), release.clone());
            Arc::new(move |r| {
                let (started, release) = (started.clone(), release.clone());
                Box::pin(async move {
                    assert_eq!(r.principal.as_deref(), Some("user"));
                    started.notify_one();
                    release.notified().await;
                    assert!(!r.cancellation().is_cancelled());
                    Ok(handoff(&format!("{SITE}/review")))
                })
            })
        };
        let journal: UcpJournal = {
            let committed = committed.clone();
            Arc::new(move |k, run| {
                let committed = committed.clone();
                Box::pin(async move {
                    assert_eq!(k["idempotencyKey"], KEY);
                    let value = run().await?;
                    committed.notify_one();
                    Ok(value)
                })
            })
        };
        let g = gateway(merchant, journal, json!([]));
        let mut transport = tokio::spawn(async move { reply(&g, create(mcp)).await });
        tokio::select! {
            v=&mut transport=>panic!("premature response: {v:?}"),
            _=started.notified()=>{},
            _=tokio::time::sleep(Duration::from_secs(3))=>panic!("merchant never started")
        }
        transport.abort();
        assert!(transport.await.unwrap_err().is_cancelled());
        release.notify_one();
        timeout(Duration::from_secs(2), committed.notified())
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn handoff_permits_exact_loopback_origin_only() {
    for (target, expected) in [
        ("http://localhost:4291/review", 201),
        ("http://localhost:4292/review", 500),
        ("http://127.0.0.1:4291/review", 500),
        ("http://user@localhost:4291/review", 500),
        ("https://shop.example/review", 500),
    ] {
        let (status, v) = reply(&simple(target, json!([])), create(false)).await;
        assert_eq!(status, expected, "{target} {v}");
    }
}

#[tokio::test]
async fn panic_does_not_expose_merchant_details_in_either_transport() {
    let g = gateway(
        Arc::new(|_| panic!("synthetic-private-detail")),
        Arc::new(|_, run| run()),
        json!([]),
    );
    for mcp in [false, true] {
        let (status, v) = reply(&g, create(mcp)).await;
        assert_eq!(status, if mcp { 200 } else { 500 }, "{v}");
        let data = v.to_string();
        assert!(!data.contains("synthetic-private-detail"));
        assert!(data.contains("internal_error"), "{v}");
    }
}

#[tokio::test]
async fn price_filter_checks_currency_per_product_in_either_order() {
    let product = |code: &str| {
        json!({"id":code,"title":code,"variants":[
            {"id":format!("{code}-one"),"title":"Single","currency":code,"amount":300,"available":true}
        ]})
    };
    for codes in [["USD", "CAD"], ["CAD", "USD"]] {
        let g = simple("unused", json!(codes.map(product)));
        for (code, expect) in [("USD", 200), ("EUR", 400)] {
            let (status, v) = reply(
                &g,
                request(
                    "catalog/search",
                    json!({
                        "filters":{"price":{"max":500}},"context":{"currency":code}
                    }),
                ),
            )
            .await;
            assert_eq!(status, expect, "{v}");
            if status == 200 {
                assert!(v.to_string().contains("USD-one"), "{v}");
                assert!(!v.to_string().contains("CAD-one"));
            }
        }
    }
}
