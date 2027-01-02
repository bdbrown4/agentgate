# AgentGate Connect for Rust

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway with Axum and Tokio. The `agentgate-connect` crate includes an independent Rust Doctor and an optional private tool server based on [rmcp](https://github.com/modelcontextprotocol/rust-sdk). It uses the Rust 2024 edition and runs without Node.

Use `agentgate_connect::testing::run_read_only_contract` to [check one read-only operation](https://bdbrown4.github.io/agentgate/docs/contract-testing/) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `agentgate_connect::transactions::TransactionJournal` to [share one approved purchase across routes](https://bdbrown4.github.io/agentgate/docs/transactions/). In a disposable fixture, `agentgate_connect::testing::run_transaction_contract` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

Use `doctor::assess_search_quality` or `agentgate-doctor-rs --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Install version 1.4.1

Use Rust 1.89 or later. From a Cargo project, add [the crate](https://docs.rs/agentgate-connect/1.4.1/agentgate_connect/). The second command installs the optional Doctor CLI from the same release.

```sh
cargo add agentgate-connect@=1.4.1
cargo install agentgate-connect --version 1.4.1 --locked --bin agentgate-doctor-rs
```

Import the library as `agentgate_connect`. Run `agentgate-doctor-rs --version` to check the CLI.

### Use a local checkout

Pin the [AgentGate checkout](https://github.com/bdbrown4/agentgate) to the revision you reviewed. If your application and the `agentgate` checkout are sibling directories, use this dependency in the application's `Cargo.toml`.

```toml
[dependencies]
agentgate-connect = { path = "../agentgate/sdks/rust", version = "=1.4.1" }
```

Cargo checks the version of the local crate. Run Doctor directly from the checkout root to verify its version.

```sh
cargo run --manifest-path sdks/rust/Cargo.toml --locked --bin agentgate-doctor-rs -- --version
# agentgate-doctor-rs 1.4.1
```

`agentgate_connect::VERSION` and Doctor's `agentgate` report field identify the installed SDK. MCP cards and the handshake use the same version by default. Set `Options.version` if your service has its own release cycle. MCP protocol revisions are negotiated separately. See the [SDK comparison](https://bdbrown4.github.io/agentgate/docs/language-reference/) for the five native implementations.

## Serve a public gateway

Import `agentgate_connect::gateway::{AgentGateway, Options}`, register handlers with `gateway.tool` and serve `gateway.router()`. The [Rust walkthrough](https://bdbrown4.github.io/agentgate/docs/native-rust/) has the full Cargo dependencies and Tokio entry point. Enable `state-sqlite`, `state-postgres` or `state-redis` only when you use those adapters. The default features support in-memory state.

Try the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/gateway.rs) on loopback. The example has one public tool, `quote_cart`, and one private inventory tool, `stock`. Two sliced loaves cost $20. The quote uses fixed data and takes no payment.

From the checkout root, run these steps in a POSIX shell with OpenSSL. Start the second terminal in `sdks/rust`. Use a fresh reader key for the example.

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

Doctor resolves relative links against the final page or catalog after redirects. A starting URL must omit credentials, the query and the fragment. Discovered links can include a query, and fragments are removed before requests. Cross-origin access is disabled by default. Even with cross-origin discovery enabled, an MCP session ID must come from the selected endpoint’s origin. Redirects cannot forward an existing session ID to another origin. The inspection checks the first 64 catalog entries and warns if more remain. It reads HTML as tokens, without executing page scripts or constructing a browser layout. The markup reader limits open tags to 131,072 and HTML links to 65,536 or 8 MiB of normalized link text. Pages over those limits fail the markup check.

On Windows, Doctor assigns the trusted stdio command to a private job before it can run. This includes descendants that a wrapper such as `npx` starts. Doctor closes stdin, gives that job 400 ms to exit and then terminates any remaining members. Cancelling the inspection drops the job. If Windows prevents job assignment, launch fails. This cleanup does not isolate the program from files, network access or other capabilities available to your account.

## Shutting down an HTTP server

Both `connect` and `serve` stop accepting connections on Ctrl+C or Unix SIGTERM. They close open MCP notification streams, then give active requests up to 60 seconds to finish. The first HTTP header block has a 10-second read deadline. `Options::body_read_timeout` defaults to 15 seconds and applies only to reading the request body.

For an embedded Axum server, clone the runtime handle before consuming the gateway. Stop accepting traffic and close MCP streams in your graceful shutdown signal. Add the shutdown events used by your platform and bound the drain time at the hosting layer.

```rust
use agentgate_connect::AgentGateway;
use std::net::SocketAddr;
use tokio::net::TcpListener;

async fn serve(listener: TcpListener, gateway: AgentGateway) -> std::io::Result<()> {
    let sessions = gateway.mcp.clone();
    axum::serve(listener, gateway.router().into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            sessions.close_all();
        })
        .await
}
```

## Upgrading from a preview or sharing storage

**Stop older native preview workers and TypeScript 3.12.2 workers sharing the same journal or payment store before starting 1.4.1.** Include queue consumers and scheduled retries. The older lock and the current atomic claim cannot coordinate the same operation. Drain in-flight requests, preserve the shared journal and reconcile uncertain outcomes with the provider before retrying. Use a coordinated cutover for rollback as well.

- `discovery_links`, `discovery_targets`, `head_tags`, `link_header`, `discovery_headers` and `agent_notice` return `GatewayResult`. Propagate or handle errors at render time. Only supply destinations configured by the operator.
- For token verification use `try_verify` or `into_authenticator` when upstream outages must remain distinguishable from invalid credentials. Keep `IntrospectionOptions::namespace` stable and unique per authority. Its default is the exact endpoint URL. Review externally stored ownership records before changing identity settings.
- A custom `Quota::admit` returns a `GatewayResult`. Native stores reserve batch cost atomically. Override `StateStore::incr_by` to do the same in a custom store. Its compatibility implementation increments one unit at a time.
- For shared A2A tasks, use `StateTaskStore` or implement atomic `AgentTaskStore::update`. The mutation can run again after a conflict, so keep it free of side effects. A custom store using the default update method relies on one gateway serializing its own writes.
- A2A reserves the `agf-task-` prefix for delegated handles. The current peer, endpoint, scopes, owner and tenant must still match to read a terminal result. A dropped stream reader stops work that has no task yet. Once a handler emits a task or continues an authorized task, the gateway commits its updates even after disconnect. Use `tasks/cancel` for explicit cancellation and check `Call::cancellation` in long-running handlers. A different worker can commit cancellation in shared storage. It cannot signal in-process work on this worker.
- `RedisStore::connect` accepts a Redis client. `PostgresStore::postgres_with` accepts an async connection factory that returns a client and drives its connection future. These constructors can reconnect on a later operation. The constructors taking an already-open socket rely on the host for replacement. A disconnected write can have an unknown outcome.
- Federated MCP tools derive parameter headers from declared `x-mcp-header` property paths on the 2026-07-28 protocol. Service callbacks cannot override those values. Review imported OpenAPI request schemas, media types and read-only fields before rollout.

## Experimental payment adapters

The host supplies the merchant, price resolver, payment method, approval policy and persistent storage. `PriceResolver::price(item, quantity)` returns the **exact total** in minor units for that quantity. The simple quote surface checks that the currency matches and the total equals `price(item, 1) × quantity`. Two units priced at 1,000 cents require a total of 2,000 cents. The surface rejects volume discounts and rounding adjustments.

Set caps with the Rust `SpendLimit` fields `per_operation`, `per_window` and `window_seconds`. When deserializing JSON, use `perOperation`, `perWindow` and `windowSeconds`. Omit unconfigured caps. An absent cap leaves that amount unrestricted and a cap of zero blocks all positive amounts. Unknown fields and explicit nulls fail deserialization. Use `SpendBudget::try_new(store, limits)?` to check all currencies, units, cap ranges and window lengths before enabling payments. `SpendBudget::new` defers those checks until the budget is used.

The AP2 verifier accepts **AgentGate’s experimental flat mandate profile**. It does not implement AP2 v0.2.0 delegated payload expansion or `open~~closed` chains. Configure the checkout and payment issuers explicitly. Supply independent merchant verification keys via `Ap2Verifier::with_merchant_keys` for the signed checkout JWT, and verify it against the merchant’s current basket.

Keep simulations in isolated tests. For the ACP and MPP sandbox constructors, set `AGENTGATE_ALLOW_SANDBOX=1` outside production. A custom test secret alone does not enable simulation. Never enable the explicit sandbox override on a live service. Reconcile ambiguous captures through provider status using the existing operation ID. For MPP, configure `MppTool::timeout` for delivery and allow verification retries only for an idempotent provider.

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

## MCP connection analytics

Use [`McpAnalytics::new`](https://bdbrown4.github.io/agentgate/docs/mcp-analytics/) to
count discovery, initialization, tool lists and tool calls. Send increments
to your application's logger or inspect hourly totals in memory. The
gateway separates successful calls, errors, pending approvals and
cancellations. This feature is off by default. The SDK sends no telemetry
to an external service.
