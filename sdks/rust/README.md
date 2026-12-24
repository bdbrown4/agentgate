# AgentGate Connect for Rust

Register typed Rust tools with the [official rmcp SDK](https://github.com/modelcontextprotocol/rust-sdk) and serve them through a private Axum router. The public [AgentGate gateway](https://bdbrown4.github.io/agentgate/docs/connect/) advertises tools and checks caller permissions. This preview targets Rust 2024 and uses the `agentgate_connect` import.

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

From this directory, run `cargo test --locked` and `cargo run --locked --example bakery -- --source 8001`. Set a fresh random service token in the environment, then run `cargo run --locked --example bakery -- 8001`. The example uses `rmcp`, `schemars`, `serde`, `serde_json`, `axum` and `tokio` alongside the connector. See [the manifest](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/Cargo.toml) for compatible versions and features.

## Native Doctor

Run `cargo run --locked --bin agentgate-doctor-rs -- https://shop.example --front-door` with a site you operate. Its HTTP and stdio checks use Rust and Tokio and run independently of Node and the gateway.

```rust
use agentgate_connect::{Doctor, doctor::{OptionsError, SiteOptions}};

async fn inspect() -> Result<bool, OptionsError> {
    let doctor = Doctor {
        expect_tools: vec!["bakery__quote_cart".into()],
        ..Doctor::default()
    };
    let opts = SiteOptions { domain_root: true, ..Default::default() };
    let report = doctor.check("http://127.0.0.1:3000", opts).await?;
    Ok(report.ok)
}
```

Use `Doctor::check_stdio` only with a trusted executable. The default settings list tools without invoking them. See [native Doctor](https://bdbrown4.github.io/agentgate/docs/native-doctor/) for explicit functional cases, limits and JSON output.

[Complete example](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/bakery.rs) · [Gateway setup](https://bdbrown4.github.io/agentgate/docs/connect/) · MIT
