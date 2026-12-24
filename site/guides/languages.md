# Choose your language

Where does your application already calculate a price or check inventory? Keep that code there. The public gateway controls which tools agents can discover and call.

| Starting point | What runs in your application | What faces the client |
| --- | --- | --- |
| [TypeScript](#typescript) | Embed the gateway or serve a private tool | The embedded gateway or the standalone gateway |
| [Python](#python), [.NET](#net), [Go](#go) or [Rust](#rust) | A private MCP service built with a Connect SDK | The [Connect gateway](/docs/connect/) on Node.js or in Docker |
| Existing MCP, A2A or OpenAPI endpoint | Keep your existing service | Select tools, skills or operations in a [JSON configuration](/docs/connect/) |
| [Doctor only](#doctor-only) | A CLI or library in any of the five languages | No gateway required |

The TypeScript SDK implements the full gateway. The four native SDKs and the standalone Connect command are [previews](/docs/support/). The gateway publishes discovery documents and WebMCP tools, checks caller access and routes A2A messages when configured. A Connect SDK serves the selected MCP handlers with a separate service credential.

## Try the same quote

The [bakery exercise](/docs/connect/#run-a-two-loaf-quote) uses fixed data. Two sliced loaves cost $20. A public caller can ask for the quote. Only a reader with `inventory:read` sees the stock tool. You can inspect the configuration without starting a service, supplying credentials or placing an order.

Choose **one** language. These examples use a checkout of [AgentGate](https://github.com/bdbrown4/agentgate) so you can try the SDKs before registry publication.

```sh
git clone https://github.com/bdbrown4/agentgate.git
cd agentgate
```

The commands below print the [service declaration](#read-the-declaration) for a private tool. To run the quote and check permissions, continue to the [Connect walkthrough](/docs/connect/#run-a-two-loaf-quote).

## TypeScript

Use the [quickstart](/docs/quickstart/) to embed the gateway in a Node.js, Express, Next.js or Fetch application. The npm package has zero runtime dependencies. Use the [TypeScript API reference](/reference/) for its exports.

```sh
npm install @bdbrown4/agentgate
```

For the [private TypeScript example](https://github.com/bdbrown4/agentgate/blob/main/connect/examples/bakery.ts), use Node.js 22.6 or later. Build from the [repository root](#try-the-same-quote) and print the service declaration with `--source`.

```sh
npm ci
npm run build
node --experimental-strip-types connect/examples/bakery.ts --source 8001
```

## Python

The [Python SDK](https://github.com/bdbrown4/agentgate/tree/main/sdks/python) turns a decorated function into a tool served through ASGI. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/bakery.py) uses type annotations to describe the input. Use Python 3.11 or later in an active virtual environment. Run from the [repository root](#try-the-same-quote).

```sh
python -m pip install "./sdks/python[example]"
python sdks/python/examples/bakery.py --source 8001
```

To inspect a site without running the example, see [Doctor for Python](/docs/native-doctor/#python).

## .NET

The [.NET SDK](https://github.com/bdbrown4/agentgate/tree/main/sdks/dotnet) registers typed C# delegates and maps a private MCP route in ASP.NET Core. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/Bakery/Program.cs) uses `Access.Public` and `Access.Scoped`. Run from the [repository root](#try-the-same-quote) with the .NET 10 SDK.

```sh
dotnet run --project sdks/dotnet/Bakery -- --source 8001
```

The library includes the [C# Doctor API](/docs/native-doctor/#c-and-net). Its CLI has a separate .NET tool package, `AgentGate.Connect.Doctor`.

## Go

The [Go module](https://github.com/bdbrown4/agentgate/tree/main/sdks/go) registers typed handlers and serves them with `net/http`. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/bakery/main.go) uses structs for the basket and result. Start in `sdks/go` inside the [checkout](#try-the-same-quote) with Go 1.26 or later.

```sh
go run ./examples/bakery --source 8001
```

See [Doctor for Go](/docs/native-doctor/#go) to inspect a service from a CLI or use the `doctor` subpackage.

## Rust

The [Rust crate](https://github.com/bdbrown4/agentgate/tree/main/sdks/rust) maps typed tools onto an Axum router. The [bakery example](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/bakery.rs) registers separate policies for quotes and inventory. Run from the [repository root](#try-the-same-quote) with stable Rust.

```sh
cargo run --locked --manifest-path sdks/rust/Cargo.toml --example bakery -- --source 8001
```

See [Doctor for Rust](/docs/native-doctor/#rust) for the Tokio API and command.

## Read the declaration

Each `--source` command prints the same [private service declaration](https://github.com/bdbrown4/agentgate/blob/main/connect/examples/bakery.json) for port 8001. Review the names, access rules and upstream address. The declaration contains the **name** of the token variable. Supply its value separately when starting the service.

Continue with [the full quote walkthrough](/docs/connect/#run-a-two-loaf-quote) to connect the service, start the gateway and compare access levels. Keep the service private. Its token grants access to all its handlers. Use an embedded [TypeScript gateway](/docs/permissions/) when you need custom approval, identity or shared storage hooks.

## Doctor only

Each runtime has an independent inspection engine. To check a website or trusted local MCP server, choose the [Node CLI](/doctor/) or a [native Doctor](/docs/native-doctor/). Website checks never call a business tool. Stdio inspection starts a local executable. Only explicitly authorized [functional cases](/docs/native-doctor/#verify-a-result-on-purpose) request tool calls.

Use TypeScript for detailed UCP validation, public cross-origin checks and [release baselines](/docs/release-review/). The native tools inspect the selected origin and report discovery, text visibility and connection readiness.
