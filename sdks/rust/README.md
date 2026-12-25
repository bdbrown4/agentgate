# AgentGate Connect for Rust

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway with Axum and Tokio. The `agentgate-connect` crate includes an independent Rust Doctor and an optional private tool server based on [rmcp](https://github.com/modelcontextprotocol/rust-sdk). It uses the Rust 2024 edition and runs without Node.

This is a **0.1.0 preview**. Pin the checkout or candidate you review. The [SDK comparison](https://bdbrown4.github.io/agentgate/docs/language-reference/) maps the TypeScript APIs to their Rust counterparts.

## Serve a public gateway

Import `agentgate_connect::gateway::{AgentGateway, Options}`, register handlers with `gateway.tool` and serve `gateway.router()`. The [Rust walkthrough](https://bdbrown4.github.io/agentgate/docs/native-rust/) has the full Cargo dependencies and Tokio entry point. Enable `state-sqlite`, `state-postgres` or `state-redis` only when you use those adapters. The default features support in-memory state.

Try the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/gateway.rs) on loopback. The example has one public tool, `quote_cart`, and one private inventory tool, `stock`. Two sliced loaves cost $20. The quote uses fixed data and takes no payment.

From the root of an [AgentGate checkout](https://github.com/bdbrown4/agentgate) run these steps in a POSIX shell with OpenSSL. Use a current stable Rust toolchain. Start the second terminal in `sdks/rust`. Use a fresh reader key for the example.

```sh
cd sdks/rust
cargo build --locked --example gateway
export PORT=8000
export AGENTGATE_PREVIEW_TOKEN="$(openssl rand -hex 32)"
cargo run --locked --example gateway
```

In another terminal in `sdks/rust`, inspect the gateway and then call the local quote yourself.

```sh
cargo run --locked --bin agentgate-doctor-rs -- doctor http://127.0.0.1:8000 --front-door --domain-root --expect-tools quote_cart --json
curl -sS http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_cart","arguments":{"quantity":2,"sliced":true}}}'
```

Look for `toolCalls` equal to `0` in Doctor and `result.structuredContent.totalCents` equal to `2000` in the curl response. Add `--bearer-env AGENTGATE_PREVIEW_TOKEN` in a shell with the same key to include `stock` in the inspection. Stop the application with Ctrl+C and clear the temporary variables. The [five-language guide](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) includes PowerShell setup.

## Native Doctor

Run `cargo run --locked --bin agentgate-doctor-rs -- https://shop.example --front-door` with a site you operate. Its HTTP and stdio checks use Rust and Tokio and run independently of Node and the gateway.

```rust
use agentgate_connect::{Doctor, doctor::{OptionsError, SiteOptions}};

async fn inspect() -> Result<bool, OptionsError> {
    let doctor = Doctor {
        expect_tools: vec!["quote_cart".into()],
        ..Doctor::default()
    };
    let opts = SiteOptions { domain_root: true, ..Default::default() };
    let report = doctor.check("http://127.0.0.1:8000", opts).await?;
    Ok(report.ok)
}
```

Use `Doctor::check_stdio` only with a trusted executable. The default settings list tools without invoking them. See [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases, limits and JSON output.

The executable `agentgate-doctor-rs` also supports `init`, `check`, `simulate` and `serve` for [portable JSON projects](https://bdbrown4.github.io/agentgate/docs/native-cli/), `connect` for separate services and `baseline` for comparing the contract a caller can see. Use `--help` for the full list. The [release review guide](https://bdbrown4.github.io/agentgate/docs/release-review/) explains why policy reports and baselines stay private.

## Optional private MCP service

Use `Connect` with typed `rmcp` tools if the public gateway runs separately. In your own project, include the example's direct dependencies for the imports below.

```rust
use agentgate_connect::{Connect, Policy};
use rmcp::{handler::server::wrapper::Json, tool};
use schemars::JsonSchema;
use serde::Serialize;

#[derive(Serialize, JsonSchema)]
struct Stock { available: u32 }

#[tool(description = "Report current sample stock.")]
async fn inventory() -> Json<Stock> {
    Json(Stock { available: 12 })
}

fn source() -> Result<serde_json::Value, agentgate_connect::ConfigError> {
    let mut service = Connect::new("bakery", "AGENTGATE_BAKERY_TOKEN")?;
    service.add((inventory_tool_attr(), inventory),
                Policy::scoped(["inventory:read"]).read_only())?;
    service.source(8001)
}
```

Use `Policy::public()` to allow anonymous callers or `Policy::scoped(["inventory:read"])` to require a scope. Register every handler before calling `source(port)` or consuming the service with `into_router()`. A private service token authorizes every handler. Bind the router to loopback and give clients separate gateway keys. Replace the reviewed source and restart the gateway whenever policy changes.

From `sdks/rust`, run `cargo test --locked` and `cargo run --locked --example bakery -- --source 8001`. Set a fresh random service token in the environment, then run `cargo run --locked --example bakery -- 8001`. The example uses `rmcp`, `schemars`, `serde`, `serde_json`, `axum` and `tokio` alongside the connector. See [the manifest](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/Cargo.toml) for compatible versions and features.

See [Connect configuration](https://bdbrown4.github.io/agentgate/docs/connect/) for the gateway and client keys. For the [full private bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/bakery.rs) the gateway namespace changes `quote_cart` to `bakery__quote_cart`. Keep separate credentials for callers and backend services.

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)
