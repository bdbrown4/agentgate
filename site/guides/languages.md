# Choose your language

Start with the application that knows your prices and access rules. It can host its own public gateway, publish discovery links and run a tool handler in the same process. Each language also has a Doctor library and command that can check a gateway written in any of the five languages.

| Walkthrough | Public gateway | Doctor command |
| --- | --- | --- |
| [TypeScript](/docs/quickstart/) | Fetch, Node HTTP, Express or Next.js | `agentgate doctor` |
| [Python](/docs/native-python/) | `AgentGateway` as an ASGI app | `agentgate-doctor-py` |
| [.NET](/docs/native-dotnet/) | `AgentGateway.Map` with ASP.NET Core | `agentgate-doctor-dotnet` |
| [Go](/docs/native-go/) | `*gateway.Gateway` as an `http.Handler` | `agentgate-doctor-go` |
| [Rust](/docs/native-rust/) | `AgentGateway::router` with Axum and Tokio | `agentgate-doctor-rs` |

The four AgentGate Connect packages are [versioned independently](/docs/support/). They run without Node.js, npm, a container or a call back to TypeScript. A browser still executes JavaScript for WebMCP. For an existing private process, see [Read the declaration](#read-the-declaration).

The [Rustbelt walkthrough](/docs/rustbelt-bakehouse/) shows how these checks fit together. Every SDK can help you answer the same four questions.

- Did the right products come back? [Score search results](/docs/search-quality/) against the IDs you expect.
- Did a quote reserve anything? [Test the same quote over three protocols](/docs/contract-testing/) and observe stock and payment attempts.
- Can two checkout paths start the same purchase? [Share a transaction journal](/docs/transactions/) and test retries across workers.
- What do clients do after deployment? [Count MCP operations](/docs/mcp-analytics/) in your application.

Porting an application? Start with [Gateway settings](/docs/native-configuration/) or [SDKs side by side](/docs/language-reference/). Use **Compare** to see any two SDKs throughout the page, such as Python and Rust. Choose **All five SDKs** to restore every column.

## Install a release

Install only the SDK you need. The TypeScript and Python installs include the Doctor command. .NET publishes a separate tool, and Go and Rust build the CLI from the same module or crate as the library.

| SDK | Add the library to an application | Install or run Doctor |
| --- | --- | --- |
| [npm](https://www.npmjs.com/package/@bdbrown4/agentgate) | `npm install @bdbrown4/agentgate@4.4.0` | `npx @bdbrown4/agentgate doctor --help` |
| [PyPI](https://pypi.org/project/agentgate-connect/) | `python -m pip install agentgate-connect==1.4.0` | `agentgate-doctor-py --help` |
| [NuGet](https://www.nuget.org/packages/AgentGate.Connect) | `dotnet add package AgentGate.Connect --version 1.4.0` | `dotnet tool install --global AgentGate.Connect.Doctor --version 1.4.0` |
| [Go modules](https://pkg.go.dev/github.com/bdbrown4/agentgate/sdks/go) | `go get github.com/bdbrown4/agentgate/sdks/go/gateway@v1.4.0` | `go install github.com/bdbrown4/agentgate/sdks/go/cmd/agentgate-doctor-go@v1.4.0` |
| [Rust crate](https://docs.rs/agentgate-connect/1.4.0/agentgate_connect/) | `cargo add agentgate-connect@=1.4.0` | `cargo install agentgate-connect --version 1.4.0 --locked --bin agentgate-doctor-rs` |

We tested these releases together. Each SDK has its own version number and release schedule. Review the [4.0 migration guide](/docs/migration/) before upgrading a running TypeScript application, especially when workers share state.

## Try the same quote

**How much for two loaves, both sliced?** Each server below answers `$20.00` using fixed data. It exposes one public tool, `quote_cart`. A caller with `inventory:read` can also see `stock`. Nothing reserves inventory, creates an order or requests a payment.

Choose **one** example below. These are the full applications used in the [public gateway tests](https://github.com/bdbrown4/agentgate/blob/main/connect/gateway-conformance.py). The individual walkthroughs above show how to build a smaller application from scratch. They use port 8010. This comparison uses port **8000** throughout.

Clone the repository and create a fresh token for the stock tool. Keep this test credential local. In a POSIX shell with OpenSSL run

```sh
git clone https://github.com/bdbrown4/agentgate.git
cd agentgate
export PORT=8000
export AGENTGATE_PREVIEW_TOKEN="$(openssl rand -hex 32)"
```

In PowerShell 7 on .NET 6 or later, after cloning the project and entering its directory, set the variables with

```powershell
$env:PORT = "8000"
$env:AGENTGATE_PREVIEW_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

Start the server in that same terminal. Then [request the quote](#request-the-quote) in a second one.

## TypeScript

The [TypeScript SDK](/docs/quickstart/) lives in [`sdks/typescript/`](https://github.com/bdbrown4/agentgate/tree/main/sdks/typescript). Its [public API](https://github.com/bdbrown4/agentgate/blob/main/sdks/typescript/src/index.ts) exports [`createAgentGateway`](https://github.com/bdbrown4/agentgate/blob/main/sdks/typescript/src/gateway.ts) to serve requests and [`probeSite`](https://github.com/bdbrown4/agentgate/blob/main/sdks/typescript/src/doctor.ts) to run Doctor. The [SDK directory](https://github.com/bdbrown4/agentgate/tree/main/sdks) links to the source for all five implementations.

The npm package has zero runtime dependencies. Use the [API reference](/reference/) for exported symbols. For the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/connect/gateway-reference.mjs), build the checkout with Node.js 22.6+ and npm, then select the compiled entry point.

```sh
npm ci
npm run build
AGENTGATE_REFERENCE=sdks/typescript/dist/index.js node connect/gateway-reference.mjs
```

In PowerShell set `$env:AGENTGATE_REFERENCE = "sdks/typescript/dist/index.js"` before running `node connect/gateway-reference.mjs`. For your own project, install `@bdbrown4/agentgate` from npm.

## Python

[Build a Python gateway](/docs/native-python/) with a decorated async handler, a JSON input schema and an ASGI application. For the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/gateway.py), use Python 3.11+ in an active virtual environment from the repository root.

```sh
python -m pip install "./sdks/python[example]"
python sdks/python/examples/gateway.py
```

The same package contains [Python Doctor](/docs/native-doctor/#python). Use `python -m agentgate_connect` if the console script is outside your path.

## .NET

[Build a .NET gateway](/docs/native-dotnet/) with a C# handler and ASP.NET Core. For the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/PublicBakery/Program.cs), use the .NET 10 SDK from the repository root.

```sh
dotnet run --project sdks/dotnet/PublicBakery --no-launch-profile
```

The library contains the [C# Doctor API](/docs/native-doctor/#c-and-net). The CLI is also packaged as the `AgentGate.Connect.Doctor` .NET tool.

## Go

[Build a Go gateway](/docs/native-go/) and mount it with `net/http`. Use Go 1.26+ for the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/gateway/main.go). Start at the repository root.

```sh
cd sdks/go
go run ./examples/gateway
```

Use the [Go Doctor](/docs/native-doctor/#go) executable or call `doctor.Check` with your own context and deadline.

## Rust

[Build a Rust gateway](/docs/native-rust/) as an Axum router with Tokio. Use current stable Rust for the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/gateway.rs) from the repository root.

```sh
cargo run --locked --manifest-path sdks/rust/Cargo.toml --example gateway
```

The crate contains the [Rust Doctor](/docs/native-doctor/#rust) API and the `agentgate-doctor-rs` binary.

## Request the quote

Open `http://127.0.0.1:8000/` to see the public links. Follow `/.well-known/ai-catalog.json` to `/mcp/server-card` and check the remote URL. The gateway also serves the Markdown home page at `/index.md`.

Save this request as `quote.json`.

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
curl -sS -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "@quote.json" http://127.0.0.1:8000/mcp
```

On Windows PowerShell use `curl.exe`. Read `result.structuredContent`. Check that `totalCents` is `2000`, `currency` is `"USD"` and `sliced` is `true`. Try `13` instead of `2`. The server rejects the request before the quote handler runs. These examples accept a single stateless request. A reusable MCP client should negotiate the protocol and keep any issued session ID.

[Replay 13 HTTP examples](/docs/native-protocols/) on this same server. Follow the two-loaf quote, read a scoped tool, negotiate a session, watch progress events and send an A2A message.

## Check what each caller sees

Run a [Doctor command](#doctor-only) in the second terminal. Use the same flags with any runtime. This example uses the built Go binary.

```sh
agentgate-doctor-go http://127.0.0.1:8000 --front-door --domain-root --expect-tools quote_cart --json
```

Check `assessments.connection.outcome` for `ready`, and `toolCalls` for `0`. To compare roles, run the next command from a shell that has the same temporary token as the server. You can start the server in the background from the first shell before doing this. Keep secrets out of command arguments.

```sh
agentgate-doctor-go http://127.0.0.1:8000 --bearer-env AGENTGATE_PREVIEW_TOKEN --expect-tools quote_cart,stock --json
```

The public list has one tool. The authenticated list has two. The public stock call gets the same unknown-tool error as a missing name. Stop the test process and clear `PORT`, `AGENTGATE_PREVIEW_TOKEN` and any example-specific variables when finished.

## Read the declaration

A second deployment option keeps a tool service private and puts a separate gateway in front of it. Choose this when different teams own public policy and private business logic, or when several services share a domain. The public gateway can run in **any** supported runtime. Its [JSON configuration](/docs/connect/#configuration-reference) selects operations and names their credentials.

These optional commands print the [same service declaration](https://github.com/bdbrown4/agentgate/blob/main/connect/examples/bakery.json) without starting a server. Use the setup steps above, then run one command from the repository root, except for Go where you start in `sdks/go`.

```sh
node --experimental-strip-types connect/examples/bakery.ts --source 8001
python sdks/python/examples/bakery.py --source 8001
dotnet run --project sdks/dotnet/Bakery -- --source 8001
go run ./examples/bakery --source 8001
cargo run --locked --manifest-path sdks/rust/Cargo.toml --example bakery -- --source 8001
```

Review the service address, tool names, scopes and token variable name. The separate gateway prefixes tool names with a namespace, for example `bakery__quote_cart`. Use the [two-process walkthrough](/docs/connect/#run-a-two-loaf-quote) for the access checks and cleanup.

## Doctor only

Use the [Node CLI](/doctor/) or a [native Doctor](/docs/native-doctor/) on a site, a public gateway in another language, or a trusted local MCP executable. A website inspection reads documents, negotiates MCP and lists tools without executing business logic. Stdio inspection starts a real process. Only explicitly authorized [functional cases](/docs/native-doctor/#verify-a-result-on-purpose) request tool calls. [Release baselines](/docs/release-review/) let you compare the visible contract before and after a deployment.
