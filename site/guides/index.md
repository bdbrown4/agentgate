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
| Follow a $20 quote through a live Next.js app | [Rustbelt Bakehouse](/docs/rustbelt-bakehouse/) |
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
| Check which records a search returns | [Score search quality with expected IDs](/docs/search-quality/) |
| Verify a $20 quote holds no stock and makes no charge | [Test one contract across three protocols](/docs/contract-testing/) |
| Race two checkout paths and recover a lost reply | [Share a transaction across protocols](/docs/transactions/) |
| Count successful MCP connections, tool lists and calls | [Use your application's monitoring system](/docs/mcp-analytics/) |
| Reduce repeated data in a response | [Measure and shorten results](/docs/efficiency/) |
| Upgrade an existing gateway or adopt the latest SDK features | [Follow the migration guide](/docs/migration/) |
| Find a type, function or import path | [Compare SDKs](/docs/language-reference/) or [browse TypeScript signatures](/reference/) |
| Contribute a fix | [Choose local checks](https://github.com/bdbrown4/agentgate/blob/main/CONTRIBUTING.md#check-a-change-locally) · [Trace one request](https://github.com/bdbrown4/agentgate/blob/main/docs/engineering/CONVENTIONS.md#follow-one-request) · [Read the SDK engineering review](https://github.com/bdbrown4/agentgate/blob/main/docs/engineering/SDK-REVIEW.md) |

## Fit the gateway into your application

Use the server that already handles HTTP in your application. Python supplies an ASGI callable. .NET maps ASP.NET Core routes. Go supplies an `http.Handler`. Rust builds an Axum router. TypeScript accepts a Fetch `Request` and returns a `Response` using one of these adapters.

- [Node.js](/docs/node/) runs a dedicated server or shares an existing listener.
- [Express](/docs/express/) passes unrelated requests to the next route.
- [Next.js](/docs/next/) connects an App Router catch-all route to the gateway.
- [Fetch API](/docs/fetch/) delegates requests directly from a compatible runtime.

Start with a public lookup. Before offering account data or changes, establish [caller identity](/docs/authentication/), enforce ownership in your application and decide which requests require [human review](/examples/handoff/).

## Verify what you publish

1. **Before deployment**, use an [isolated integration test](/examples/verification/) to check the result and any changes to business records. For a local MCP process, you can [authorize specific stdio test cases](/doctor/#run-functional-cases-over-stdio).
2. **After deployment**, run [Doctor’s three MCP assessments](/doctor/#three-mcp-assessments). Website checks inspect discovery links, text-only visibility and connection readiness without executing business tools.
3. **During operation**, use [MCP counters](/docs/mcp-analytics/) to compare listings and calls. Measure completed orders from the records your application owns.

Before deploying, check the [support policy](/docs/support/), [protocol matrix](/docs/compatibility/) and [deployment checklist](/docs/deployment/). Browser capabilities and payment integrations have different maturity levels from the core gateway.
