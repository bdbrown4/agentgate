//! Standalone example using only the native gateway.
use agentgate_connect::gateway::{
    AgentGateway, AgentOptions, ApiKey, Guides, NoticeOptions, Options, Page, handler,
    markdown_page, prefers_markdown, web_mcp_loader,
};
use axum::http::Method;
use axum::response::{Html, IntoResponse};
use serde_json::json;
use uuid::Uuid;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("PORT")
        .unwrap_or_else(|_| "8000".into())
        .parse()?;
    let url = format!("http://127.0.0.1:{port}");
    let name = "Example Bakery";
    let mut g = AgentGateway::new(Options {
        description: "Pickup quotes for a local bakery.".into(),
        server_name: "bakery".into(),
        version: "1.0.0".into(),
        instructions:
            "Use quote_cart for an estimate. No inventory is held and no payment is taken.".into(),
        keys: vec![ApiKey {
            key: std::env::var("AGENTGATE_PREVIEW_TOKEN")?,
            name: Some("reader".into()),
            scopes: vec!["inventory:read".into()],
        }],
        origins: vec!["https://reader.example".into()],
        guides: Guides {
            agents: true,
            agents_markdown: true,
            llms_txt: true,
            tokens: true,
            count_tokens: None,
            facts: vec![("Policy".into(), "Pickup only.".into())],
        },
        web_mcp: json!({"credentials":"omit","result":"structured"}),
        a2a: AgentOptions {
            public: true,
            provider: Some(json!({"organization":name,"url":url})),
            documentation_url: Some(format!("{url}/agents")),
            skills: vec![
                json!({"id":"plan","name":"Plan pickup","description":"Check pickup details."}),
            ],
            on_message: Some(handler(|_, _| async move {
                Ok(
                    json!({"kind":"message","role":"agent","messageId":Uuid::new_v4().to_string(),"parts":[{"kind":"text","text":"Pickup only."},{"kind":"data","data":{"pickup":true}}]}),
                )
            })),
            ..Default::default()
        },
        ..Options::site(name, &url)
    })?;
    let hints = json!({
        "readOnlyHint":true, "destructiveHint":false,
        "idempotentHint":true, "openWorldHint":false
    });
    let quote = json!({
        "name":"quote_cart", "title":"Quote a basket",
        "description":"Price a basket of sourdough loaves.", "public":true, "annotations":hints,
        "inputSchema":{
            "type":"object", "additionalProperties":false, "required":["quantity"],
            "properties":{
                "quantity":{"type":"integer","minimum":1,"maximum":12},
                "sliced":{"type":"boolean","default":false}
            }
        },
        "outputSchema":{
            "type":"object", "additionalProperties":false, "required":["totalCents","currency","sliced"],
            "properties":{
                "totalCents":{"type":"integer"}, "currency":{"type":"string"}, "sliced":{"type":"boolean"},
                "detail":{"type":"string","x-agentgate-compact":"omit"}
            }
        }
    });
    g.tool(quote, |args, call| async move {
        call.progress(1.0, Some(1.0), Some("Priced")).await;
        let quantity = args["quantity"].as_f64().expect("validated integer") as i64;
        Ok(json!({
            "content":[{"type":"text","text":format!("Estimated total ${}.00.", quantity * 10)}],
            "structuredContent":{
                "totalCents":quantity * 1000, "currency":"USD",
                "sliced":args["sliced"]==true,"detail":"Pickup only."
            }
        }))
    })?;
    let inventory = json!({
        "name":"stock", "description":"Read internal stock.", "scopes":["inventory:read"],
        "annotations":hints, "inputSchema":{"type":"object","additionalProperties":false}
    });
    g.tool(inventory,|_,_|async {
        Ok(json!({"content":[{"type":"text","text":"8 loaves"}],"structuredContent":{"remaining":8}}))
    })?;
    let policy = json!({"uri":"bakery://policy","name":"Pickup policy","mimeType":"text/plain"});
    g.resource(policy, |_,_| async {
        Ok(json!({"contents":[{"uri":"bakery://policy","mimeType":"text/plain","text":"Pickup only."}]}))
    })?;
    let orders = json!({
        "uri":"bakery://orders", "name":"Order instructions",
        "mimeType":"text/plain", "scopes":["inventory:read"]
    });
    g.resource(orders, |_, _| async {
        Ok(json!({"contents":[{"uri":"bakery://orders","text":"Staff only."}]}))
    })?;
    for key in ["plan", "staff"] {
        let mut descriptor = json!({
            "name":key, "description":"Plan pickup.", "arguments":[{"name":"day","required":true}]
        });
        if key == "staff" {
            descriptor["scopes"] = json!(["inventory:read"])
        }
        g.prompt(descriptor, |args, _| async move {
            let day = args["day"].as_str().unwrap_or_default();
            let content = json!({"type":"text","text":format!("Pickup on {day}")});
            Ok(json!({"messages":[{"role":"user","content":content}]}))
        })?;
    }
    for path in ["/", "/index.md"] {
        for method in [Method::GET, Method::HEAD] {
            g.route(method, path, false, |g, req, _| async move {
                let page = Page {
                    absolute: true,
                    markdown_url: Some("/index.md".into()),
                    ..Default::default()
                };
                let mcp = g.absolute("/mcp");
                let accept = req
                    .headers
                    .get("accept")
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or_default();
                let mut reply = if req.uri.path() == "/index.md" || prefers_markdown(accept) {
                    let md =
                        format!("# Example Bakery\n\nConnect via MCP at {mcp}\n\nPickup only.\n");
                    markdown_page(md, true)
                } else {
                    let head = g.head_tags(&page).expect("valid public paths");
                    let notice = g
                        .agent_notice(&page, &NoticeOptions::default())
                        .expect("valid public paths");
                    let html = format!(
                        r#"<!doctype html><html><head>{head}</head><body>
<h1>Example Bakery</h1><p>Connect via MCP at <a href="/mcp">{mcp}</a></p>
{notice}
<a href="/.well-known/mcp-server-card.json">MCP tool card</a>
<a href="/.well-known/agent-card.json">A2A card</a></body></html>"#
                    );
                    Html(html).into_response()
                };
                g.discovery_headers(reply.headers_mut(), &page)
                    .expect("valid public paths");
                reply
            })?;
        }
    }
    g.route(Method::GET, "/webmcp.mjs", false, |_, _, _| async move {
        (
            [(axum::http::header::CONTENT_TYPE, "text/javascript")],
            web_mcp_loader(),
        )
            .into_response()
    })?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let sessions = g.mcp.clone();
    axum::serve(
        listener,
        g.router()
            .into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let _ = tokio::signal::ctrl_c().await;
        sessions.close_all();
    })
    .await?;
    Ok(())
}
