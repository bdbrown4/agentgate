# Rust and Axum

Run the gateway as an Axum router on Tokio. The application owns the listener and the business handlers. The Rust Doctor can inspect that listener without loading JavaScript or contacting a second gateway.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

Use `agentgate_connect::testing::run_read_only_contract` to [check one read-only operation](contract-testing.md) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `agentgate_connect::transactions::TransactionJournal` to [share one approved purchase across routes](transactions.md). In a disposable fixture, `agentgate_connect::testing::run_transaction_contract` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

## Install the SDK

Use stable Rust 1.89 or newer with the 2024 edition. Create a new binary and install the Doctor executable from the [same crate](https://crates.io/crates/agentgate-connect).

```sh
cargo new --edition 2024 --bin rust-bakery
cd rust-bakery
cargo install agentgate-connect --version 1.4.0 --locked --bin agentgate-doctor-rs
```

Replace the empty `[dependencies]` section in `Cargo.toml` with this one. Cargo uses a hyphen in the package name and Rust uses an underscore in the crate name.

```toml
[dependencies]
agentgate-connect = "=1.4.0"
axum = { version = "0.8.9", default-features = false, features = ["tokio", "http1"] }
serde_json = "1"
tokio = { version = "1", features = ["macros", "net", "rt-multi-thread", "signal"] }
```

This example uses the default feature set. To bring in a durable adapter, enable the corresponding `state-sqlite`, `state-postgres` or `state-redis` feature on `agentgate-connect`.

## Register the tool

Save the following file as `src/main.rs`. The quantity is a required integer between 1 and 12. An omitted `sliced` value means false. Additional properties are rejected. `readOnlyHint` describes the operation to clients. The explicit public setting controls access.

```rust
use agentgate_connect::gateway::{AgentGateway, NoticeOptions, Options, Page};
use axum::http::{HeaderMap, Method};
use axum::response::{Html, IntoResponse};
use serde_json::json;
use std::net::SocketAddr;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::var("PORT").unwrap_or_else(|_| "8010".into()).parse()?;
    if port == 0 {
        return Err("PORT must be between 1 and 65535".into());
    }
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

    let page = Page { absolute: true, ..Page::default() };
    let head = gateway.head_tags(&page)?;
    let notice = gateway.agent_notice(&page, &NoticeOptions::default())?;
    let mut headers = HeaderMap::new();
    gateway.discovery_headers(&mut headers, &page)?;
    let mcp = gateway.absolute("/mcp");
    let html = format!("<!doctype html><html><head>{head}</head><body>\
        <h1>Example Bakery</h1><p>Connect at <a href='/mcp'>{mcp}</a></p>\
        <a href='/.well-known/mcp-server-card.json'>MCP tool card</a>\
        {notice}</body></html>");
    let home = move |_, _, _| {
        let reply = (headers.clone(), Html(html.clone()));
        async move { reply.into_response() }
    };
    gateway.route(Method::GET, "/", false, home.clone())?;
    gateway.route(Method::HEAD, "/", false, home)?;

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let sessions = gateway.mcp.clone();
    let app = gateway.router().into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, app).with_graceful_shutdown(async move {
        let _ = tokio::signal::ctrl_c().await;
        sessions.close_all();
    }).await?;
    Ok(())
}
```

The schema limits quantity before the async closure runs. The example accepts integer-valued JSON numbers and converts them to small integers for arithmetic. The router takes ownership of the gateway. The service includes peer connection information so the gateway can distinguish remote addresses when address-based quotas are enabled.

### Access and discovery

Rust option fields use snake case, such as `base_path` on `Options`. Tool descriptors use JSON field names. Choose `"public": true` or a nonempty `"scopes": ["stock:read"]`. Scoped tools need a configured identity source. To require approval, set `"requiresApproval": true` and configure the `approvals` field on `Options`. `"timeoutMs"` is a positive integer in milliseconds and defaults to 30,000. To restrict a resource or prompt, include `"scopes"` in its descriptor too. An unscoped resource or prompt is visible to anyone who can access that endpoint.

Registration rejects unknown descriptor fields such as `requires_approval` and `scope`. Propagate the error with `?` before starting the listener. The same applies to `head_tags`, `agent_notice` and `discovery_headers`. The example prepares a single static page and reuses its headers for GET and HEAD.

For [payment budgets](native-payments.md), the Rust struct `SpendLimit` has fields `per_operation`, `per_window` and `window_seconds`. In JSON those keys are `perOperation`, `perWindow` and `windowSeconds`. A missing cap leaves that amount unrestricted. A cap of zero blocks positive amounts. Omit unset fields because explicit nulls fail deserialization. Use `SpendBudget::try_new(store, limits)?` to reject invalid or duplicate currency rules before enabling payments.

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

Open a second terminal with Cargo's bin directory on your PATH.

```sh
agentgate-doctor-rs http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

The installed binary is `agentgate-doctor-rs`. In an async test import `agentgate_connect::Doctor` and `agentgate_connect::doctor::SiteOptions`. Call `Doctor::default().check(url, options).await` and handle the result before inspecting the findings.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- Complete registration before calling `router()`. For dispatch inside existing middleware, keep an `Arc<AgentGateway>` and pass Axum requests to `handle`. Keep the public URL, proxy prefix and gateway `base_path` in sync. Axum nesting can strip a prefix before the nested service sees the request.
- Clone an `Arc` for shared application services. Do not hold a blocking lock across an await point. Return a `GatewayResult` from a tool and keep provider diagnostics on the server.
- Use `call.principal` to check ownership. Observe `call.cancellation` in long operations. If the task moves work into a spawned task, explicitly arrange for it to end or reconcile on cancellation.
- Use a shared state adapter when decisions need to survive a restart. Persist a business operation ID before a retryable external side effect.

[The complete Axum example](../sdks/rust/examples/gateway.rs) shows a staff-only tool, an A2A skill, catalog discovery, guides and the WebMCP module. It uses `PORT` with a default of `8000`.

The separate [Connect command](connect.md) serves HTTP on `127.0.0.1` by default. Without `--port`, it uses a nonstandard port from `site.url` or falls back to `3000`. For example, `https://shop.example:8443` selects `8443`. Both `https://shop.example:443` and `http://127.0.0.1:80` select `3000`. Terminate public HTTPS at the reverse proxy.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.
