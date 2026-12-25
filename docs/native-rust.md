# Rust and Axum

Run the gateway as an Axum router on Tokio. The application owns the listener and the business handlers. The Rust Doctor can inspect that listener without loading JavaScript or contacting a second gateway.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

## Set up the preview

Use a current stable Rust toolchain with the 2024 edition. Use a checkout of the [AgentGate repository](https://github.com/bdbrown4/agentgate). The commands below use the reviewed source tree while registry publication is pending. Start in the repository root.

Create a new binary at the top of the checkout.

```sh
cargo new --edition 2024 --bin rust-bakery
cd rust-bakery
```

Replace the empty `[dependencies]` section in `Cargo.toml` with this one. Cargo uses a hyphen in the package name and Rust uses an underscore in the crate name.

```toml
[dependencies]
agentgate-connect = { path = "../sdks/rust" }
axum = { version = "0.8.9", default-features = false, features = ["tokio", "http1"] }
serde_json = "1"
tokio = { version = "1", features = ["macros", "net", "rt-multi-thread"] }
```

This example uses the default feature set. To bring in a durable adapter, enable the corresponding `state-sqlite`, `state-postgres` or `state-redis` feature on `agentgate-connect`.

## Register the tool

Save the following file as `src/main.rs`. The quantity is a required integer between 1 and 12. An omitted `sliced` value means false. Additional properties are rejected. `readOnlyHint` describes the operation to clients. The explicit public setting controls access.

```rust
use agentgate_connect::gateway::{AgentGateway, NoticeOptions, Options, Page};
use axum::http::Method;
use axum::response::{Html, IntoResponse};
use serde_json::json;
use std::net::SocketAddr;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("PORT").unwrap_or_else(|_| "8010".into()).parse()?;
    let url = format!("http://127.0.0.1:{port}");
    let mut gateway = AgentGateway::new(Options {
        disabled: vec!["a2a".into()],
        ..Options::site("Example Bakery", url)
    })?;
    let descriptor = json!({
        "name": "quote_cart",
        "public": true,
        "description": "Price a pickup order without reserving stock.",
        "annotations": {"readOnlyHint": true, "destructiveHint": false},
        "inputSchema": {
            "type": "object",
            "required": ["quantity"],
            "additionalProperties": false,
            "properties": {
                "quantity": {"type": "integer", "minimum": 1, "maximum": 12},
                "sliced": {"type": "boolean"}
            }
        }
    });
    gateway.tool(descriptor, |args, _call| async move {
        let quantity = args["quantity"].as_f64().expect("validated integer") as i64;
        Ok(json!({
            "content": [{
                "type": "text", "text": format!("Estimated total ${}.00.", quantity * 10)
            }],
            "structuredContent": {
                "totalCents": quantity * 1000,
                "currency": "USD",
                "sliced": args["sliced"] == true
            }
        }))
    })?;

    gateway.route(Method::GET, "/", false, |g, _, _| async move {
        let page = Page { absolute: true, ..Page::default() };
        let head = g.head_tags(&page);
        let notice = g.agent_notice(&page, &NoticeOptions::default()).expect("fixed paths");
        let mcp = g.absolute("/mcp");
        Html(format!("<!doctype html><html><head>{head}</head><body>\
            <h1>Example Bakery</h1><p>Connect at <a href='/mcp'>{mcp}</a></p>\
            <a href='/.well-known/mcp-server-card.json'>MCP tool card</a>\
            {notice}</body></html>")).into_response()
    })?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let app = gateway.router().into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).await?;
    Ok(())
}
```

The schema limits quantity before the async closure runs. The example accepts integer-valued JSON numbers and converts them to small integers for arithmetic. The router takes ownership of the gateway. The service includes peer connection information so the gateway can distinguish remote addresses when address-based quotas are enabled.

## Start the server

```sh
cargo run
```

Leave the server running. In a second terminal, open the catalog at `http://127.0.0.1:8010/.well-known/ai-catalog.json` and the connection card at `http://127.0.0.1:8010/mcp/server-card`. The card advertises `http://127.0.0.1:8010/mcp`. The example leaves A2A disabled until you have an agent skill to expose. If `PORT` is set, substitute its value for `8010` throughout.

## Quote a cart

Save this request as `quote.json` in your second terminal's working directory.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "quote_cart",
    "arguments": { "quantity": 2, "sliced": true }
  }
}
```

```sh
curl -sS -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "@quote.json" http://127.0.0.1:8010/mcp
```

On Windows PowerShell, use `curl.exe`. The response has `result.structuredContent.totalCents = 2000`, `currency = "USD"` and `sliced = true`. Try a quantity of `13` or `"2"`. Both give JSON-RPC error `-32602` before the price function runs. This example sends a single request to a gateway that accepts stateless requests. A general MCP client should negotiate the revision and respect any session ID it receives.

## Inspect with Rust Doctor

Open a second terminal in the repository's `sdks/rust` directory.

```sh
cargo run --locked --bin agentgate-doctor-rs -- http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

The installed binary is `agentgate-doctor-rs`. In an async test import `agentgate_connect::Doctor` and `agentgate_connect::doctor::SiteOptions`. Call `Doctor::default().check(url, options).await` and handle the result before inspecting the findings.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- Complete registration before calling `router()`. For dispatch inside existing middleware, keep an `Arc<AgentGateway>` and pass Axum requests to `handle`. Keep the public URL, proxy prefix and gateway `base_path` in sync. Axum nesting can strip a prefix before the nested service sees the request.
- Clone an `Arc` for shared application services. Do not hold a blocking lock across an await point. Return a `GatewayResult` from a tool and keep provider diagnostics on the server.
- Use `call.principal` to check ownership. Observe `call.cancellation` in long operations. If the task moves work into a spawned task, explicitly arrange for it to end or reconcile on cancellation.
- Use a shared state adapter when decisions need to survive a restart. Persist a business operation ID before a retryable external side effect.

[The complete Axum example](../sdks/rust/examples/gateway.rs) shows a staff-only tool, an A2A skill, catalog discovery, guides and the WebMCP module.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.
