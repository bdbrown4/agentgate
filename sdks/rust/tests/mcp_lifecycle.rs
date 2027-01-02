//! Regression coverage against an in-process Axum gateway with no listener.
use agentgate_connect::gateway::*;
use axum::{
    body::{Body, Bytes, to_bytes},
    http::{HeaderValue, Request},
    response::Response,
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};

const ROOT: &str = "https://site.example";
fn options() -> Options {
    Options {
        guides: Guides {
            agents: true,
            agents_markdown: true,
            ..Default::default()
        },
        ..Options::site("Fixture", ROOT)
    }
}
fn rpc(method: &str, params: Value) -> Request<Body> {
    Request::post(format!("{ROOT}/mcp"))
        .header("content-type", "application/json")
        .body(Body::from(
            json!({"jsonrpc":"2.0","id":7,"method":method,"params":params}).to_string(),
        ))
        .unwrap()
}
async fn bytes(r: Response) -> Bytes {
    to_bytes(r.into_body(), 1 << 20).await.unwrap()
}
async fn data(r: Response) -> Value {
    let raw = bytes(r).await;
    serde_json::from_slice(&raw).unwrap_or_else(|_| panic!("{raw:?}"))
}

#[tokio::test]
async fn dropped_tool_waiter_triggers_cleanup_and_two_cancellation_audits() {
    let audit = Arc::new(Mutex::new(vec![]));
    let log = audit.clone();
    let mut g = AgentGateway::new(Options {
        on_event: Some(Arc::new(move |event| log.lock().unwrap().push(event))),
        ..options()
    })
    .unwrap();
    let entered = Arc::new(Notify::new());
    let cleaned = Arc::new(Notify::new());
    let (start, finish) = (entered.clone(), cleaned.clone());
    g.tool(json!({"name":"mark","public":true}), move |_, ctx| {
        let (start, finish) = (start.clone(), finish.clone());
        async move {
            start.notify_one();
            ctx.cancellation.cancelled().await;
            tokio::task::yield_now().await;
            finish.notify_one();
            Ok(json!({}))
        }
    })
    .unwrap();
    let g = Arc::new(g);
    let request =
        tokio::spawn(async move { g.handle(rpc("tools/call", json!({"name":"mark"}))).await });
    timeout(Duration::from_secs(1), entered.notified())
        .await
        .unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    timeout(Duration::from_secs(1), cleaned.notified())
        .await
        .unwrap();
    let events = audit.lock().unwrap();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(events.iter().all(|e| e["cancelled"] == true));
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "request" && e["status"] == 499)
    );
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "tool_call" && e["ok"] == false)
    );
}
#[tokio::test]
async fn progress_sender_does_not_extend_the_response_lifetime() {
    let copy = Arc::new(Mutex::new(None::<Call>));
    let parked = copy.clone();
    let mut g = AgentGateway::new(options()).unwrap();
    g.tool(json!({"name":"read","public":true}), move |_, ctx| {
        let parked = parked.clone();
        async move {
            ctx.progress(1.0, None, Some("started")).await;
            *parked.lock().unwrap() = Some(ctx);
            Ok(json!({"finished":true}))
        }
    })
    .unwrap();
    let mut request = rpc(
        "tools/call",
        json!({"name":"read","_meta":{"progressToken":"one"}}),
    );
    request
        .headers_mut()
        .append("accept", HeaderValue::from_static("text/plain"));
    request
        .headers_mut()
        .append("accept", HeaderValue::from_static("text/event-stream"));
    let r = Arc::new(g).handle(request).await;
    assert_eq!(r.headers()["content-type"], "text/event-stream");
    let output = timeout(Duration::from_secs(1), bytes(r)).await.unwrap();
    let text = std::str::from_utf8(&output).unwrap();
    assert!(text.contains("notifications/progress") && text.contains("finished"));
    let late = copy.lock().unwrap().take().unwrap();
    assert!(late.cancellation.is_cancelled());
    late.progress(2.0, None, Some("late")).await;
}
#[tokio::test]
async fn prompts_validate_arguments_and_panics_keep_the_request_id() {
    let mut g = AgentGateway::new(options()).unwrap();
    g.prompt(
        json!({"name":"plan","arguments":[{"name":"day","required":true},{"name":"option"}]}),
        |_, _| async { Ok(json!({"messages":[]})) },
    )
    .unwrap();
    g.resource(
        json!({"uri":"fixture://local","name":"fixture"}),
        |_, _| async { panic!("private detail") },
    )
    .unwrap();
    g.prompt(json!({"name":"broken"}), |_, _| async {
        panic!("private detail")
    })
    .unwrap();
    let g = Arc::new(g);
    let v = data(g.handle(rpc("prompts/get", json!({"name":"plan"}))).await).await;
    assert_eq!(v["error"]["code"], -32602);
    assert_eq!(
        v["error"]["message"],
        "Missing required argument for plan: day"
    );
    let v = data(
        g.handle(rpc(
            "prompts/get",
            json!({"name":"plan","arguments":{"day":"Monday"}}),
        ))
        .await,
    )
    .await;
    assert!(v["result"]["messages"].is_array());
    for (kind, args) in [
        ("resources/read", json!({"uri":"fixture://local"})),
        ("prompts/get", json!({"name":"broken"})),
    ] {
        let v = data(g.handle(rpc(kind, args)).await).await;
        assert_eq!(
            v,
            json!({"jsonrpc":"2.0","id":7,"error":{"code":-32603,"message":"Internal error"}})
        );
    }
}
#[tokio::test]
async fn structured_tool_failures_handle_non_object_metadata() {
    let mut gateway = AgentGateway::new(options()).unwrap();
    gateway
        .tool(
            json!({"name": "quote", "public": true, "outputSchema": {"type": "object"}}),
            |_, _| async {
                Ok(json!({
                    "isError": true,
                    "structuredContent": {"reason": "unavailable"},
                    "_meta": "invalid"
                }))
            },
        )
        .unwrap();
    let response = Arc::new(gateway)
        .handle(rpc("tools/call", json!({"name": "quote"})))
        .await;
    let reply = data(response).await;
    assert_eq!(reply["id"], 7);
    let result = &reply["result"];
    assert_eq!(result["isError"], true);
    assert!(result.get("structuredContent").is_none());
    assert_eq!(
        result["_meta"]["io.github.bdbrown4.agentgate/errorData"],
        json!({"reason": "unavailable"})
    );
}

#[tokio::test]
async fn private_failures_reach_the_server_sink_without_exposing_details() {
    for hook in [true, false] {
        let events = Arc::new(Mutex::new(vec![]));
        let log = events.clone();
        let mut options = options();
        options.on_error = Some(Arc::new(move |kind, key, detail| {
            log.lock().unwrap().push(format!("{kind} {key} {detail}"))
        }));
        if hook {
            options.before = Some(handler(|_, _| async {
                Err(GatewayError::internal("private hook reason"))
            }));
        }
        let mut g = AgentGateway::new(options).unwrap();
        g.tool(json!({"name":"read","public":true}), |_, _| async {
            Err(GatewayError::internal("private tool reason"))
        })
        .unwrap();
        let v = data(
            Arc::new(g)
                .handle(rpc("tools/call", json!({"name":"read"})))
                .await,
        )
        .await;
        assert_eq!(v["result"]["isError"], true);
        assert!(!v.to_string().contains("private"));
        let rows = events.lock().unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].contains("read private"));
    }
}
#[test]
fn typo_in_access_or_approval_field_fails_registration() {
    let mut g = AgentGateway::new(options()).unwrap();
    for field in ["requires_approval", "requiresAproval", "scope"] {
        assert!(
            g.tool(
                json!({"name":"unreachable","public":true,(field):true}),
                |_, _| async { unreachable!() }
            )
            .is_err()
        );
    }
    assert!(
        g.tool(
            json!({"name":"unreachable","public":true,"requiresApproval":1}),
            |_, _| async { unreachable!() }
        )
        .is_err()
    );
    assert!(
        g.resource(
            json!({"name":"read","uri":"private://local","scope":["secret"]}),
            |_, _| async { unreachable!() }
        )
        .is_err()
    );
    assert!(
        g.prompt(json!({"name":"read","scope":["secret"]}), |_, _| async {
            unreachable!()
        })
        .is_err()
    );
}

async fn session(g: &Arc<AgentGateway>, who: Option<&str>) -> Response {
    let mut req = rpc("initialize", json!({"protocolVersion":"2025-11-25"}));
    if let Some(token) = who {
        req.headers_mut()
            .insert("x-api-key", token.parse().unwrap());
    }
    g.handle(req).await
}
fn sid(r: Response) -> String {
    r.headers()["mcp-session-id"].to_str().unwrap().into()
}

#[tokio::test]
async fn cards_and_handshake_use_the_configured_or_crate_version() {
    for (configured, expected) in [("", env!("CARGO_PKG_VERSION")), ("7.2.1", "7.2.1")] {
        let g = Arc::new(
            AgentGateway::new(Options {
                version: configured.into(),
                ..options()
            })
            .unwrap(),
        );
        assert_eq!(g.connection_card()["version"], expected);
        assert_eq!(g.tool_card(&Principal::guest(""))["version"], expected);
        let reply = data(session(&g, None).await).await;
        assert_eq!(reply["result"]["serverInfo"]["version"], expected);
    }
}

#[tokio::test]
async fn session_budget_shares_anonymous_group_and_preserves_other_owners() {
    let g = Arc::new(
        AgentGateway::new(Options {
            keys: ["alice", "bob"]
                .map(|s| ApiKey {
                    key: s.into(),
                    name: None,
                    scopes: vec![],
                })
                .to_vec(),
            mcp_session_limits: McpSessionLimits {
                total: 3,
                per_principal: 2,
            },
            ..options()
        })
        .unwrap(),
    );
    let alice = sid(session(&g, Some("alice")).await);
    let first = sid(session(&g, None).await);
    let second = sid(session(&g, None).await);
    let third = sid(session(&g, None).await);
    let current = g.mcp.ids();
    assert_eq!(current.len(), 3);
    assert!(current.contains(&alice) && current.contains(&third) && current.contains(&second));
    assert!(!current.contains(&first));
    let failed = data(session(&g, Some("bob")).await).await;
    assert_eq!(failed["error"]["code"], -32000);
    let live = g
        .handle(
            Request::get(format!("{ROOT}/mcp"))
                .header("x-api-key", "alice")
                .header("mcp-session-id", &alice)
                .header("accept", "text/plain")
                .header("accept", "text/event-stream")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(live.status(), 200);
    assert_eq!(
        data(session(&g, Some("alice")).await).await["error"]["code"],
        -32000
    );
    g.mcp.close_all();
    assert!(timeout(Duration::from_secs(1), bytes(live)).await.is_ok());
    assert!(g.mcp.ids().is_empty());
}
#[tokio::test]
async fn singleton_mcp_headers_reject_duplicates() {
    let g = Arc::new(AgentGateway::new(options()).unwrap());
    for h in ["mcp-name", "mcp-method", "mcp-protocol-version"] {
        let mut r = rpc("tools/list", json!({}));
        r.headers_mut().append(h, HeaderValue::from_static("one"));
        r.headers_mut().append(h, HeaderValue::from_static("two"));
        assert_eq!(g.handle(r).await.status(), 400);
    }
}
