# AgentGate documentation

**[Choose your language](/docs/languages/)** to host the public gateway and run Doctor in TypeScript, Python, .NET, Go or Rust. Each implementation works independently. [Installation instructions](/docs/languages/#install-a-release) include the library and CLI for each runtime.

Choose the operations in your application, describe their inputs and decide who can call them. AgentGate serves discovery documents, routes requests and checks tool policies. Your application supplies the answer.

## Try one operation

Imagine a reader asks, “What time does the library close on Saturday?” An assistant can follow a link from the library homepage to its MCP server, read the schema for `get_hours` and request Saturday’s hours. A reader can understand the sentence it returns and a calendar app can use the structured time and time zone.

The [TypeScript quickstart](/docs/quickstart/) builds this path on localhost with Node.js 22.6 or later and npm. To run the same two-loaf quote in any of the five languages, use the [embedded bakery examples](/docs/languages/#try-the-same-quote). You can also [try the playground](/playground/) without installing anything.

## Start with your goal

| I want to… | Start here |
| --- | --- |
| See what an agent can find on my site | [Run Doctor](/doctor/) |
| Run the gateway inside my application | [Python](/docs/native-python/), [.NET](/docs/native-dotnet/), [Go](/docs/native-go/), [Rust](/docs/native-rust/) or [TypeScript](/docs/quickstart/) |
| Start with JSON and a sample catalog | [Try the CLI in any of the five languages](/docs/native-cli/) |
| Find the equivalent API in another language | [Compare SDKs side by side](/docs/language-reference/) |
| Put a gateway in front of a private service | [Serve a local quote with AgentGate Connect](/docs/connect/) |
| Inspect a website or MCP server without Node | [Run a native Doctor](/docs/native-doctor/) |
| Check a local MCP tool's response | [Run functional cases over stdio](/doctor/#run-functional-cases-over-stdio) |
| Choose a protocol and check its test coverage | [Compare protocols and adoption criteria](/docs/protocol-adoption/) |
| Connect an existing function | [Register a tool](/docs/quickstart/) |
| Help an agent find the endpoint from my homepage | [Add discovery links](/docs/discovery/) |
| Let an agent work with the page a user has open | [Add WebMCP](/docs/webmcp/) |
| Accept a task from another agent | [Publish an A2A skill](/docs/a2a/) |
| Reuse a remote MCP server or A2A agent | [Configure federation](/docs/federation/) |
| Expose selected operations from an API specification | [Import OpenAPI operations](/docs/openapi/) |
| Take a shopper from a quote to a reviewed payment | [Explore experimental payment integrations](/docs/payments/) |
| Share rate counters, tasks or approvals across workers | [Choose a state store](/docs/multi-instance/) |
| Verify a $20 quote holds no stock and makes no charge | [Test one contract across three protocols](/docs/contract-testing/) |
| Race two checkout paths and recover a lost reply | [Share a transaction across protocols](/docs/transactions/) |
| Count successful MCP connections, tool lists and calls | [Use your application's monitoring system](/docs/mcp-analytics/) |
| Reduce repeated data in a response | [Measure and shorten results](/docs/efficiency/) |
| Upgrade a TypeScript deployment from 3.x to 4.0 | [Follow the migration guide](/docs/migration/) |
| Find a public type, function or import path | [Browse the API reference](/reference/) |

## Fit the gateway into your application

Use the server that already handles HTTP in your application. Python supplies an ASGI callable. .NET maps ASP.NET Core routes. Go supplies an `http.Handler`. Rust builds an Axum router. TypeScript accepts a Fetch `Request` and returns a `Response` using one of these adapters.

- [Node.js](/docs/node/) runs a dedicated server or shares an existing listener.
- [Express](/docs/express/) passes unrelated requests to the next route.
- [Next.js](/docs/next/) connects an App Router catch-all route to the gateway.
- [Fetch API](/docs/fetch/) delegates requests directly from a compatible runtime.

Start with a public lookup. Before offering account data or changes, establish [caller identity](/docs/authentication/), enforce ownership in your application and decide which requests require [human review](/examples/handoff/).

## Verify what you publish

Can a client **find** the endpoint? Can the intended caller **use** it? Does your application return **the right result**? Website checks cover discovery and advertised contracts. Use the [integration test recipe](/examples/verification/) to exercise your own fixture or [test a local MCP tool](/doctor/#run-functional-cases-over-stdio) with CLI 3.11.0 or later.

Before deploying, check the [support policy](/docs/support/), [protocol matrix](/docs/compatibility/) and [deployment checklist](/docs/deployment/). Browser capabilities and payment integrations have different maturity levels from the core gateway.
