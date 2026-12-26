use super::*;

use agentgate_connect::gateway::{AgentGateway, GatewayError, Options, Principal, approval::*};

pub const SITE: &str = "https://review.example";

pub fn reviewer(name: &str) -> Option<Principal> {
    (!name.is_empty()).then(|| Principal {
        id: name.into(),
        name: name.into(),
        anonymous: false,
        scopes: if name == "admin" {
            vec!["approvals:admin".into()]
        } else {
            vec![]
        },
        tenant: Some(if name == "outside" { "other" } else { "bakery" }.into()),
    })
}

pub async fn exchange(g: AgentGateway, c: &Value) -> StoreResult<Value> {
    exchange_shared(Arc::new(g), c).await
}
pub async fn exchange_shared(g: Arc<AgentGateway>, c: &Value) -> StoreResult<Value> {
    exchange_using(c, |request| g.handle(request)).await
}

pub async fn exchange_using<F, Fut>(c: &Value, serve: F) -> StoreResult<Value>
where
    F: FnOnce(axum::extract::Request) -> Fut,
    Fut: std::future::Future<Output = axum::response::Response>,
{
    use axum::{
        body::{Body, to_bytes},
        extract::ConnectInfo,
        http::Request,
    };
    let mut builder = Request::builder()
        .method(text(c, "method"))
        .uri(text(c, "path"));
    if !c["headers"]
        .as_object()
        .is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case("host")))
    {
        builder = builder.header("host", "review.example")
    }
    if let Some(fields) = c["headers"].as_object() {
        for (key, val) in fields {
            builder = builder.header(key, val.as_str().unwrap_or_default());
        }
    }
    if c["remote"] != false {
        let ip = c["remote"].as_str().unwrap_or("127.0.0.1").parse()?;
        builder = builder.extension(ConnectInfo(std::net::SocketAddr::new(ip, 1234)))
    }
    let r = serve(builder.body(Body::from(text(c, "body").to_owned()))?).await;
    let mut headers = json!({});
    for (key, val) in r.headers() {
        headers[key.as_str()] = json!(val.to_str()?);
    }
    let status = r.status().as_u16();
    let body = String::from_utf8(to_bytes(r.into_body(), 4 << 20).await?.to_vec())?;
    Ok(json!({"status":status,"headers":headers,"body":body}))
}
pub async fn run(s: &SharedStore, c: &Value) -> StoreResult<Value> {
    if c["action"] == "http" {
        let mut options = ApprovalOptions {
            path: "/review".into(),
            csrf_secret: Some("fixture-only".into()),
            separate_requester: true,
            require: vec!["reserve".into()],
            describe: Some(Arc::new(|_, _| "Hold <one> loaf.".into())),
            channels: vec![
                ("offline".into(), Arc::new(|_| Box::pin(async { Ok(None) }))),
                (
                    "host".into(),
                    Arc::new(|d| {
                        Box::pin(async move {
                            Ok((d.arguments["channel"]==true).then(||json!({"isError":true,"content":[{"type":"text","text":"Sent"}]})))
                        })
                    }),
                ),
            ],
            ..ApprovalOptions::default()
        };
        if c["noSession"] != true {
            options.authenticate_approver = Some(Arc::new(|req, _| {
                Box::pin(async move {
                    Ok(reviewer(
                        req.headers
                            .get("x-reviewer")
                            .and_then(|s| s.to_str().ok())
                            .unwrap_or_default(),
                    ))
                })
            }))
        }
        let gate = ApprovalGate::new(s.clone(), options)?;
        let mut g = AgentGateway::new(Options {
            base_path: "/api".into(),
            authenticators: vec![Arc::new(|key, _| {
                Box::pin(async move {
                    Ok(if matches!(key.as_str(), "alice" | "bob") {
                        reviewer(&key)
                    } else {
                        None
                    })
                })
            })],
            approvals: Some(Arc::new(gate)),
            ..Options::site("Approval test", SITE)
        })?;
        let store = s.clone();
        g.tool_with_parser(
            json!({"name":"reserve","description":"Request a hold","public":true,"inputSchema":{"type":"object"}}),
            |args| async move {
                Ok(match args["quantity"].as_str(){
                    Some(q)=>json!({"units":q.parse::<u64>().unwrap()}),
                    None=>args
                })
            },
            move |args,_|{
                let s=store.clone();
                async move{
                    let n=s.incr("effects",None).await.map_err(|e|GatewayError::internal(e.to_string()))?;
                    Ok(json!({"content":[{"type":"text","text":"Executed"}],"structuredContent":{"executed":n,"units":args["units"]}}))
                }
            }
        )?;
        if let Some(requests) = c["analytics"].as_array() {
            use agentgate_connect::gateway::{McpAnalytics, McpAnalyticsOptions};
            let events = Arc::new(std::sync::Mutex::new(Vec::new()));
            let log = events.clone();
            let metrics = McpAnalytics::new(McpAnalyticsOptions {
                classify: Some(Arc::new(|req| {
                    match req.headers.get("x-hint").and_then(|h| h.to_str().ok()) {
                        Some("throw") => panic!("classifier offline"),
                        Some("test") => "test",
                        Some("monitor") => "monitor",
                        Some("referral") => "referral",
                        _ => "private",
                    }
                })),
                on_count: Some(Arc::new(move |row| {
                    log.lock().unwrap().push(row);
                    panic!("sink offline");
                })),
                ..Default::default()
            })?;
            g.set_mcp_analytics(metrics.clone());
            g.tool(json!({"name":"quote","description":"Local quote","public":true,"inputSchema":{"type":"object"}}),
                |args,_|async move{Ok(json!({"content":[{"type":"text","text":"private"}],"isError":args["fail"]==true,"structuredContent":{"approval":{"status":"pending"}}}))})?;
            let app = Arc::new(g);
            let mut responses = Vec::new();
            for request in requests {
                responses.push(exchange_shared(app.clone(), request).await?);
            }
            return Ok(
                json!({"events":*events.lock().unwrap(),"snapshot":metrics.snapshot(),"responses":responses}),
            );
        }
        return exchange(g, c).await;
    }
    let gate = ApprovalGate::new(
        s.clone(),
        ApprovalOptions {
            url: Some(Arc::new(|id| format!("{SITE}/api/review/{id}"))),
            pending_limit: c["limit"].as_i64().unwrap_or(100),
            ttl: Duration::from_millis(c["ttlMs"].as_u64().unwrap_or(300000)),
            ..ApprovalOptions::default()
        },
    )?;
    let id = text(c, "id");
    Ok(match text(c, "action") {
        "check" => {
            gate.check(
                &reviewer(text(c, "caller")).unwrap(),
                text(c, "tool"),
                &c["args"],
                ApprovalCheck {
                    revision: c["revision"].as_str(),
                    independent: c["independent"] == true,
                },
            )
            .await?
        }
        "get" => json!(gate.get(id).await?),
        "revoke" => json!(gate.revoke(id).await?),
        "decide" => json!(
            gate.decide(
                id,
                text(c, "decision"),
                reviewer(text(c, "reviewer")).as_ref()
            )
            .await?
        ),
        _ => return Err("invalid approval action".into()),
    })
}
