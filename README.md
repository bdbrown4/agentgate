# AgentGate

<a href="https://bdbrown4.github.io/agentgate/playground/">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/agentgate-poster.png">
    <img src="docs/assets/agentgate-demo.webp" width="1440" alt="AgentGate connects one bakery pricing function to MCP, WebMCP and A2A. Two sliced loaves cost $20. Open the playground.">
  </picture>
</a>

**“How much for two loaves, both sliced?”**

An AI assistant got a **$20.00 quote** and a pickup window from
[Rustbelt Bakehouse](https://rustbeltbakehouse.com/). The bakery’s
`quoteCart` function calculated the total without reserving stock or
charging the shopper.

**AgentGate is an open-source gateway for AI agents.** Give agents access
to your application through MCP tools, WebMCP browser actions and A2A
messages. You decide which operations to expose and who can use them.

**TypeScript 4.4.1** and **AgentGate Connect 1.4.1** for **Python, .NET,
Go and Rust** each run a gateway and Doctor in the application’s own
runtime. A Python app can host its own tools, for example, and a Go
developer can check that deployment with the Go version of Doctor.

[Install an SDK](#install-an-sdk) ·
[Try the playground](https://bdbrown4.github.io/agentgate/playground/) ·
[Test one quote three ways](https://bdbrown4.github.io/agentgate/docs/contract-testing/) ·
[Recover a lost payment reply](https://bdbrown4.github.io/agentgate/docs/transactions/) ·
[Check search quality](docs/search-quality.md) ·
[Check your site](#check-a-site-before-installing) ·
[Upgrade guide](#upgrading-agentgate) ·
[Release notes](CHANGELOG.md#441---2027-01-02)

## Install an SDK

Choose the runtime your app already uses. Each guide starts with a working
gateway. The four Connect SDKs run independently of Node.js.

| SDK guide | Install in an existing project | Package |
| --- | --- | --- |
| [TypeScript](https://bdbrown4.github.io/agentgate/docs/quickstart/) | `npm install @bdbrown4/agentgate@4.4.1` | [npm](https://www.npmjs.com/package/@bdbrown4/agentgate) |
| [Python](https://bdbrown4.github.io/agentgate/docs/native-python/) | `python -m pip install agentgate-connect==1.4.1` | [PyPI](https://pypi.org/project/agentgate-connect/) |
| [.NET](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) | `dotnet add package AgentGate.Connect --version 1.4.1` | [NuGet](https://www.nuget.org/packages/AgentGate.Connect) |
| [Go](https://bdbrown4.github.io/agentgate/docs/native-go/) | `go get github.com/bdbrown4/agentgate/sdks/go/gateway@v1.4.1` | [Go module](https://pkg.go.dev/github.com/bdbrown4/agentgate/sdks/go/gateway) |
| [Rust](https://bdbrown4.github.io/agentgate/docs/native-rust/) | `cargo add agentgate-connect@=1.4.1` | [Rust crate](https://docs.rs/agentgate-connect/1.4.1/agentgate_connect/) |

TypeScript and Python include the Doctor CLI. Install the [.NET tool](https://www.nuget.org/packages/AgentGate.Connect.Doctor)
separately or [build the Go or Rust command](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release).
All five CLIs accept the same [portable JSON starter](https://bdbrown4.github.io/agentgate/docs/native-cli/).
Use `init --portable` to create it.

[Try the $20 quote locally](#run-the-same-quote-in-your-language) ·
[Compare SDK APIs](https://bdbrown4.github.io/agentgate/docs/language-reference/) ·
[Browse the five implementations](sdks/README.md)

## Rustbelt Bakehouse in production

On December 16, 2026, the assistant followed discovery links from the bakery’s
homepage to its MCP server. It made three read-only calls without signing in.

| Tool | What the assistant asked | What Rustbelt returned |
|---|---|---|
| `search_products` | Find the Original Sourdough Batard | A product ID, the $10 price and the option to slice it |
| `get_pickup_options` | When can I pick it up? | Available dates and local pickup windows |
| `quote_cart` | Price two loaves with `sliced: true` | `totalCents: 2000`, `currency: "USD"` and a pickup window |

The pickup window was January 8, 2027, from 3:30 to 6:30 p.m. ET in Mentor, Ohio.

**Try a fresh quote.** Connect a Streamable HTTP MCP client to
`https://rustbeltbakehouse.com/mcp` and ask for the next available pickup.

> Can I get two Original Sourdough Batards, both sliced? Tell me the next
> available pickup time and the total. Stop at the quote.

Prices and dates can change. [Browse the bakery’s tools and ordering guide](https://rustbeltbakehouse.com/agents).

### Would a $20 quote still pass if it reserved the loaves?

The same test can ask over MCP, a WebMCP tool in a browser and A2A.
Give it the expected price and an independent view of inventory, holds
and payment attempts. If a route returns $20 but starts a payment,
the test stops on that route. The [contract testing guide](docs/contract-testing.md)
shows all five SDKs, including the case where only one loaf is left.
Run it against an isolated application fixture.

### What if two tabs start checkout for the same review?

Rustbelt starts its test with 40 loaves so a stockout can’t hide a duplicate
checkout. Both routes share one purchase ID. A
[transaction claim](docs/transactions.md) in Firestore selects one route
before either can contact Stripe. The test drops a provider reply, restarts
the app and checks that the original attempt can resume with the same
idempotency key. The offline provider must see one payment object and the
bakery must record one stock hold. A separate verified payment result is
required before the bakery creates the order.

### Did a client list tools or call one?

A monitor can list all nine tools without asking for a price. The
[optional MCP counters](docs/mcp-analytics.md) send operation counts to
your own logger. They distinguish listings from calls and successful
results from errors, even inside HTTP 200 responses. They omit tool names,
arguments and session IDs. To count successful quotes specifically, measure
that outcome in the bakery’s pricing code.

### What the bakery wired up

Rustbelt runs **AgentGate** in Next.js. It exposes **nine server
tools** using `nextHandlers`.
AgentGate validates each basket against the bakery’s `quoteInput` schema.
Rustbelt checks for expired holds, then `quoteCart` reads Firestore to check stock,
slicing, prices and pickup rules. The A2A pickup skill calls the same function.

<details>
<summary>See how Rustbelt registers <code>quote_cart</code></summary>

The bakery’s `tool()` helper turns a handler and an input schema into a
public MCP tool.

```ts
const quoteModeGuidance =
  'Prefer "responseMode": "compact" to show totals and pickup groups. ' +
  'The default "full" includes images and extra product details.';

tool(
  'quote_cart', 'Price a basket',
  'Validate a basket, discounts and pickup dates. Returns USD cents. No inventory hold or charge. ' + quoteModeGuidance,
  quoteInput,
  async ({ responseMode, ...args }: CartInput & { responseMode?: 'full' | 'compact' }) => {
    await checkExpiredHolds();
    const quote = await quoteCart(args);
    return { quote: selectResponse(quote, responseMode, compactQuote) };
  },
);
```

AgentGate’s `selectResponse` keeps the full quote by default. When a client
asks for `responseMode: "compact"`, Rustbelt’s `compactQuote` lists each item
once under its pickup date and leaves out photos. Both modes use the same
prices, discounts and pickup windows.

</details>

In supported browsers, React loads [`/webmcp.js`](https://rustbeltbakehouse.com/webmcp.js)
and adds **five WebMCP actions** for the cart, pickup and checkout review.
The `add_current_product` form lets the shopper confirm a selection.
A quote and a private checkout preview both leave stock available.
When the shopper continues to payment, the bakery rechecks the basket.
It commits the inventory hold and checkout record together before giving
the shopper a Stripe payment link or a card confirmation secret.

[Follow the production integration and its isolated tests](docs/rustbelt-bakehouse.md).

## Run the same quote in your language

[Start a local bakery](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote)
in any of the five languages. The example uses fixed data and a deliberately
restricted inventory tool. It runs independently of the live store.

| Request | Public shopper | Caller with `inventory:read` |
| --- | --- | --- |
| List available tools | `quote_cart` | `quote_cart` and `stock` |
| Call `quote_cart` with `{"quantity":2,"sliced":true}` | $20.00 | $20.00 |
| Call `stock` directly | `Unknown tool` | 8 loaves |

Doctor can [compare the two tool lists](https://bdbrown4.github.io/agentgate/docs/languages/#check-what-each-caller-sees)
without invoking either tool. To verify the actual result, use the
[example request](https://bdbrown4.github.io/agentgate/docs/languages/#request-the-quote).

Running the [two-process example](https://bdbrown4.github.io/agentgate/docs/connect/#run-a-two-loaf-quote)
instead? Its private service uses [different test data](connect/contract.json).
The gateway exposes `bakery__quote_cart` and the restricted
`bakery__check_inventory`, which returns 12 loaves to an authorized caller.

| Start here | Public gateway source | Doctor command |
| --- | --- | --- |
| [TypeScript](https://bdbrown4.github.io/agentgate/docs/quickstart/) | [Node HTTP and Fetch](https://github.com/bdbrown4/agentgate/blob/main/connect/gateway-reference.mjs) | `npx @bdbrown4/agentgate doctor` |
| [Python](https://bdbrown4.github.io/agentgate/docs/native-python/) | [ASGI](https://github.com/bdbrown4/agentgate/blob/main/sdks/python/examples/gateway.py) | `agentgate-doctor-py` |
| [.NET](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) | [ASP.NET Core](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/PublicBakery/Program.cs) | `agentgate-doctor-dotnet` |
| [Go](https://bdbrown4.github.io/agentgate/docs/native-go/) | [net/http](https://github.com/bdbrown4/agentgate/blob/main/sdks/go/examples/gateway/main.go) | `agentgate-doctor-go` |
| [Rust](https://bdbrown4.github.io/agentgate/docs/native-rust/) | [Axum](https://github.com/bdbrown4/agentgate/blob/main/sdks/rust/examples/gateway.rs) | `agentgate-doctor-rs` |

The [interoperability tests](https://bdbrown4.github.io/agentgate/docs/compatibility/#agentgate-connect)
pair each of the five Doctor implementations with each public gateway.
That gives 25 combinations. In each pairing the tests check public access,
scoped access and a gateway with MCP disabled.

Already running an MCP server, A2A agent or API described by OpenAPI?
[Select operations in a configuration file](https://bdbrown4.github.io/agentgate/docs/connect/).
Any of the five gateways can host those routes.

## Check a site before installing

Doctor can inspect a compatible site or a local MCP server even if the
server uses another framework. The [Python, .NET, Go and Rust checks](https://bdbrown4.github.io/agentgate/docs/native-doctor/)
run without Node.js.

[Run AgentGate Doctor in your browser](https://bdbrown4.github.io/agentgate/doctor/)
on a public HTTPS page you manage, or select **Run live example** to try
the hosted catalog. To inspect that same catalog locally with Node.js 22.6+
and npm, run

```sh
npx @bdbrown4/agentgate@4.4.1 doctor https://agentgate-mentor-catalog.vercel.app/ --front-door
```

Replace the catalog URL with your homepage to check your own deployment.
Doctor gives you [three MCP assessments](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#three-mcp-assessments)
in the terminal and with `--json`.

- **Machine-readable discovery** checks how a client can find your endpoint
  through metadata, HTTP links or a published card.
- **Text-only discoverability** checks whether the endpoint URL survives when
  a reader strips the HTML tags. Add `--front-door` to check your homepage’s
  negotiated Markdown too.
- **Connection readiness** shows whether Doctor could complete the MCP
  handshake and list tools with the credentials you supplied, or anonymously.

A client can follow a link in `<head>` even when a text reader misses it.
Put the full MCP URL in the page text or Markdown so the reader can show it
to the user. The client may still require setup or approval.

**Website checks never invoke business tools.** Doctor compares the tool card against
`tools/list` for duplicate or missing names, schema differences and mismatched
annotations. If a tool offers full and compact responses, Doctor also
[warns](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#compact-response-guidance)
when agents have to read its parameter schema to discover compact mode.

Discovery does not guarantee use. Measure actual tool calls separately.

### Does your MCP server start from a command?

If your client config has a `command` and `args`, you can check that server
directly on your machine. Put the executable and its arguments after `--`.
For example, to check that a local server advertises `lookup`, run

```sh
npx @bdbrown4/agentgate@4.4.1 doctor --stdio --expect-tools lookup -- node ./server.mjs
```

Doctor negotiates MCP, follows every page of `tools/list` within its limits
and checks tool names, schema structure, descriptions and annotations.
Missing optional hints count as MCP defaults. Contradictory read-only and
destructive hints raise a warning. Malformed hints fail the check.
Use `--json` before `--` for CI. A local server needs no public URL.

**Only start a command you trust.** The server runs with your permissions.
Startup can download software or change files even though the default
check sends zero `tools/call` requests. See [local stdio checks](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#check-a-local-stdio-server)
for environment variables, limits and older servers.

**Does the lookup return the right record?** You can
[try a local test server and case file](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#run-functional-cases-over-stdio)
that check for `Sample found`. Review the inputs first. These calls can have
side effects, so use a disposable test environment.

```sh
npx @bdbrown4/agentgate@4.4.1 doctor --stdio --cases ./cases.json --allow-tools lookup -- node ./server.mjs
```

The allowlist must match the exact set of tools in the file. Text and
whole-object checks stop at the first failure. Website checks and the
hosted service cannot run cases.

### Can a shopper find the loaf?

A search for “sourdough” found 17 products. Adding “bread” returned zero.
The MCP connection worked in both cases. [Search quality](docs/search-quality.md)
checks the returned IDs against the records you expect. Include queries
that should have no matches so a broad fallback cannot hide the problem.

```sh
npx @bdbrown4/agentgate@4.4.1 doctor --search-quality examples/search-quality/menu.json --json
```

Run this from a checkout or download the [sample file](examples/search-quality/menu.json).
All five Doctors score the file offline. With a separate, explicitly
authorized local plan, Doctor can also check a read-only MCP search tool.

### What changed since you approved the server?

A server can update its tool card and `tools/list` together. Both might agree
today even though a checkout tool just changed its read-only hint. Use a
[reviewed baseline](https://bdbrown4.github.io/agentgate/docs/release-review/)
to catch that change without calling the tool.

```sh
npx @bdbrown4/agentgate@4.4.1 baseline capture https://shop.example/ --profile public --out candidate.json
# After independent review, keep the approved file on a protected branch.
npx @bdbrown4/agentgate@4.4.1 baseline compare https://shop.example/ --profile public --against approved.json --json
```

Baselines work with other MCP implementations too. If you run AgentGate,
use `@bdbrown4/agentgate/governance` to compare private tool access and
approval rules. Use `@bdbrown4/agentgate/federation` to review selected
upstreams before connecting and record what actually loaded at startup.
These preview features are opt-in. Keep the reports private.

### Measure a saved response

Use a local JSON fixture to see how much data a client receives. The report
shows UTF-8 bytes, estimated tokens, repeated objects and image URLs, and
whether MCP text mirrors the structured result.

```sh
npx @bdbrown4/agentgate@4.4.1 efficiency ./quote.json --max-bytes 4096 --json
```

The optional budget fails a CI check when the response exceeds it.
For [automatic compact responses](https://github.com/bdbrown4/agentgate/blob/main/docs/efficiency.md#automatic-compact-responses),
mark optional details such as product images with `"x-agentgate-compact": "omit"`
in the output schema. Clients can request `responseMode: "compact"` while
the default stays full. [See the catalog example](https://github.com/bdbrown4/agentgate/blob/main/examples/public-catalog/gateway.ts).

## 1. Install and try a local gateway

The next four steps use the [TypeScript SDK](sdks/typescript/README.md) on
Node.js 22.6+ with npm. The package has zero runtime dependencies and a
[GitHub Packages mirror](https://github.com/bdbrown4/agentgate/packages).
For another runtime, use the [SDK guides](#install-an-sdk).

Start in an ESM project. In an empty directory, run `npm init -y` and
`npm pkg set type=module` first. For interactive setup, replace `init`
below with `init --guided`. Both commands preserve an existing config file.

```sh
npm install @bdbrown4/agentgate@4.4.1
npx @bdbrown4/agentgate init
```

`init` creates `agentgate.config.ts` with a sample catalog and a
`search_products` tool. Set `site.name` and `site.url` in the file. For the
local server, use `http://127.0.0.1:3000`. These commands use Node's built-in
TypeScript support. If your Node 22 release requires a flag, use the
[explicit Node commands](https://bdbrown4.github.io/agentgate/docs/quickstart/#check-and-serve).

```sh
npx @bdbrown4/agentgate check
npx @bdbrown4/agentgate serve
```

Connect an MCP client to `http://127.0.0.1:3000/mcp` and list tools to
find `search_products`. Open `http://127.0.0.1:3000/llms.txt` to see the discovery links.
The starter serves gateway routes only. A 404 at `/` is expected until
you add a homepage.
Replace the sample handler with a call to your own catalog before deploying.

## 2. Mount the gateway in your app

The CLI and your application can use the same exported `gateway`. For example,
this `agentgate.config.ts` exposes just one public tool. Its instructions appear
in both `initialize` and `server/discover`, so keep them safe for public readers.
Use the local URL below for the Node example. Before deploying, change
`site.url` to your public URL so discovery documents point to the right host.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway({
  site: { name: 'Example Shop', url: 'http://127.0.0.1:3000' },
  access: { requireExplicitPolicy: true },
  rateLimit: { windowMs: 60_000, max: 120 },
  mcp: {
    instructions: 'Use get_store_hours before suggesting a visit.',
    tools: [{
      name: 'get_store_hours',
      public: true,
      description: 'Get this shop’s regular hours in Eastern time.',
      inputSchema: { type: 'object', properties: {} },
      handler: () => ({
        content: [{ type: 'text', text: 'Monday to Friday, 9 am to 5 pm Eastern.' }],
      }),
    }],
  },
});
```

For a Fetch API app, pass a `Request` to `gateway.handle(request)` and
return the resulting `Response`. For Express, Next.js or Node HTTP, use
the matching adapter below.

### Express or Connect

Mount the middleware on your existing `app` before body parsers consume the request.

```ts
import { expressMiddleware } from '@bdbrown4/agentgate';
import { gateway } from './agentgate.config.ts';

app.use(expressMiddleware(gateway));
```

### Next.js App Router

Set `basePath: '/agent'` on the gateway. Place `agentgate.config.ts` next to
`app/` and put this handler in `app/agent/[...path]/route.ts`. The MCP
endpoint becomes `/agent/mcp`.

```ts
import { nextHandlers } from '@bdbrown4/agentgate';
import { gateway } from '../../../agentgate.config';

export const { GET, HEAD, POST, DELETE, OPTIONS } = nextHandlers(gateway);
```

### Node HTTP

```ts
import { createServer } from 'node:http';
import { nodeHandler } from '@bdbrown4/agentgate';
import { gateway } from './agentgate.config.ts';

createServer(nodeHandler(gateway)).listen(3000, '127.0.0.1');
```

See the [Express example](https://github.com/bdbrown4/agentgate/blob/main/examples/express/README.md) and
[Next.js example](https://github.com/bdbrown4/agentgate/blob/main/examples/next/README.md) for complete apps.

## 3. Secure your tools

- **Anonymous callers receive no scopes**, even when no keys are configured.
  Mark intentionally open tools `public: true`. By default, AgentGate rejects
  tools without an explicit policy at startup and during plugin registration.
  Use `access.requireExplicitPolicy: false` only for a temporary 2.x migration.
- **Restrict sensitive tools.** Give each tool the scopes it needs, such as
  `scopes: ['orders:read']`. Configure an identity source that grants those
  scopes. For API keys, keep the key on the server and send it as
  `Authorization: Bearer …` or `X-Api-Key`. Set `auth.required: true` to
  require credentials for MCP and A2A while keeping discovery public.
- **Check inbound requests.** Set `site.url` to the address clients actually
  use. Review the [inbound MCP policy and permissions](https://github.com/bdbrown4/agentgate/blob/main/docs/permissions.md)
  before deploying behind a proxy. Add destination aliases to `mcp.allowedHosts`.
  CORS grants nothing by default. List trusted browser origins in `cors.origins`.
  A wildcard CORS grant alone never authorizes an additional MCP origin.
  Native clients can omit Origin.
- **Make writes deliberate.** Tool annotations describe intended behavior.
  Enforce authorization in the gateway and business rules in your handler.
  Use the [approval integration](https://github.com/bdbrown4/agentgate/blob/main/docs/approver-integration.md) when an
  action requires human review.
- **Monitor usage.** Configure `rateLimit` for your traffic and use `onEvent`
  for audit events. Review [data boundaries](https://github.com/bdbrown4/agentgate/blob/main/docs/data-boundaries.md)
  before deciding what to log.

## 4. Verify the deployed site

Run `check` on the config before deploying. Run Doctor against the public URL
afterward. For a site offering negotiated Markdown and cross-origin public
documents, add the optional checks below.

```sh
npx @bdbrown4/agentgate doctor https://shop.example/ --front-door --origin https://reader.example --json
```

`--front-door` checks the initial HTML, GET and HEAD headers, Markdown responses
and public documents. `--origin` tests public reads from the supplied reader
origin. Exit code `0` allows warnings and skips, `1` indicates failed checks,
and `2` means the run was incomplete or the command was invalid.

**What can a shopping assistant read before JavaScript runs?** Try the
[Mentor Kitchen Supply demo](https://bdbrown4.github.io/agentgate/demo/) with the
same six checks you can run against your own shop.

```sh
npx @bdbrown4/agentgate doctor https://bdbrown4.github.io/agentgate/demo/ --storefront --disable mcp,a2a,guides
```

`--storefront` looks for products and offers in JSON-LD, compares sampled
names with the initial HTML and linked Markdown, and checks for checkout
instructions and declarative WebMCP forms. It never submits a form.
The example disables server routes because the Pages demo runs in the
browser. Keep those checks enabled on your own gateway.
[Doctor reference](https://bdbrown4.github.io/agentgate/doctor/)

## Can a client find your server from a domain or a directory?

Test those paths independently. A client starting with a domain can read
the public AI Catalog and follow its connection card. A directory can
index the same server through the official MCP Registry.

```sh
npx @bdbrown4/agentgate doctor https://shop.example.com --domain-root
curl -fsS https://shop.example.com/mcp/server-card -o card.json
npx @bdbrown4/agentgate registry export card.json > server.json
npx @bdbrown4/agentgate registry validate server.json
```

Replace the sample host with your deployment. Export and validation are
offline and cover remote servers with fixed public HTTPS URLs. Follow
the [publishing guide](https://bdbrown4.github.io/agentgate/docs/mcp-registry/)
to verify your namespace and submit the reviewed metadata. After publication,
add `--registry com.example.shop/storefront` to Doctor with your exact server
name. It checks the active listing against your live MCP URL. Client setup
and user approval still determine who can connect.

## What agents can discover

| Surface | Default path | Purpose |
|---|---|---|
| Site map | `/llms.txt` | Public Markdown guide to the site and tools |
| Agent guides | `/agents` and `/agents.md` | Optional HTML and Markdown guides |
| AI Catalog | `/.well-known/ai-catalog.json` | Typed discovery index |
| MCP connection card | `/mcp/server-card` | Public connection details (SEP-2127) |
| Connection card alias | `/.well-known/mcp/server-card.json` | Same public connection details for domain-based clients |
| MCP tool card | `/.well-known/mcp-server-card.json` | Tools, resources and prompts visible to this caller |
| MCP | `POST /mcp` | Streamable HTTP with tools, resources and prompts |
| A2A card | `/.well-known/agent-card.json` | Agent identity and skills, also available at the legacy `/.well-known/agent.json` |
| A2A | `POST /a2a` | Send messages and manage tasks over JSON-RPC |
| WebMCP | `/webmcp.js` | Load directly or use [`loadWebMcp`](https://github.com/bdbrown4/agentgate/blob/main/docs/storefront.md#load-browser-tools) for page-specific tools and cleanup. Supports `window.toolManager` and older `modelContext` browsers. |
| Health | `/health` | Liveness check |

Gateway routes respect `basePath`. Gateway responses advertise the catalog and
enabled interfaces with HTTP `Link` headers. To advertise them on your own pages,
use `agentHeadTags` and `agentDiscoveryHeaders` with the same page-specific
`markdownUrl`. Use `agentNotice` for a visible link. Your app chooses which
pages and data are public.

- [Guides and host-page discovery](https://github.com/bdbrown4/agentgate/blob/main/docs/guides.md) covers HTML, HTTP headers, Markdown negotiation and token estimates.
- [Storefront integration](https://github.com/bdbrown4/agentgate/blob/main/docs/storefront.md) shows catalog JSON-LD, optional inventory counts and an editable WebMCP form. Use only public product descriptions and omit unknown details.
- [Public documents](https://github.com/bdbrown4/agentgate/blob/main/docs/public-documents.md) explains cross-origin reads, content preferences and request counts.

## Optional integrations

| Capability | When to use it |
|---|---|
| [OAuth and custom identity](https://github.com/bdbrown4/agentgate/blob/main/docs/config-reference.md) | Connect your identity system. Use [shared OAuth storage](https://github.com/bdbrown4/agentgate/blob/main/docs/oauth-state.md) to register and redeem grants across instances. |
| [Tool validation](https://github.com/bdbrown4/agentgate/blob/main/docs/validation.md) | Check tool inputs and [structured outputs](https://github.com/bdbrown4/agentgate/blob/main/docs/validation.md#structured-tool-results) with the built-in JSON Schema subset or supply a validator. |
| [A2A reply formats](https://github.com/bdbrown4/agentgate/blob/main/docs/a2a-reply.md) | Use `a2aReplyParts` to return a single structured reply when a client requests JSON. |
| [State stores](https://github.com/bdbrown4/agentgate/blob/main/docs/multi-instance.md) | Start with in-memory state. Select `/state/redis`, `/state/postgres` or `/state/sqlite` when you need an adapter. |
| [Payments (experimental)](https://github.com/bdbrown4/agentgate/blob/main/docs/payments.md) | Import `@bdbrown4/agentgate/payments` only when you need payment orchestration. Your provider handles settlement. The guide lists supported roles and limits for AP2, ACP and MPP. |
| [OpenAPI import](https://github.com/bdbrown4/agentgate/blob/main/docs/openapi.md) | Map selected operations in an existing API to tools. |
| [MCP and A2A federation](https://github.com/bdbrown4/agentgate/blob/main/docs/federation.md) | Import selected tools and delegate messages to existing servers. [Restrict destinations or pause outbound calls](https://github.com/bdbrown4/agentgate/blob/main/docs/federation.md#control-outbound-connections) while local tools keep working. |

## Protocol adoption policy

AgentGate integrates existing protocols. We start with a task a developer
needs to support and a client that can perform it. We look for a public
specification, independent use and tests that other developers can repeat.

**Stable** covers established protocols with verified interoperability for
the listed workflows. **Experimental** covers working integrations that
still need testing with your browser, client or provider. **Under consideration**
means we’re evaluating a concrete use case without promising a release.
**Unsupported** means AgentGate provides no adapter or compatibility guarantee.

| Protocol or format | Adoption | What ships today |
|---|---|---|
| MCP | Stable | Streamable HTTP. Official client tests cover `2026-07-28` (default) and `2025-11-25`. Older clients can use `2025-06-18`, `2025-03-26` and `2024-11-05`. |
| A2A | Stable | JSON-RPC messages, streams and tasks. Send `A2A-Version: 1.0` for 1.0. Without the header, clients get legacy 0.3. |
| WebMCP | Experimental | Browser tool registration and form annotations in compatible browsers. |
| AI Catalog | Experimental | Discovery index at `/.well-known/ai-catalog.json`, version `0.9` by default. |
| UCP | Experimental | [Shopping subset](https://bdbrown4.github.io/agentgate/docs/ucp/) of `2026-08-25`. Serve a catalog over REST and MCP, then opt into merchant-owned cart, checkout and order handlers. |
| ACP | Experimental | Merchant checkout sessions, revision `2026-04-17`. |
| AP2 | Experimental | [AgentGate’s flat merchant profile](docs/native-checkout.md#require-ap2-consent) based on AP2 v0.2. Nested delegation and concatenated credentials are unsupported. |
| MPP | Experimental | One-time charges for HTTP resources and MCP tools. |

The [adoption guide](https://bdbrown4.github.io/agentgate/docs/protocol-adoption/)
explains the evidence and limits for each entry. [SDK maturity](https://bdbrown4.github.io/agentgate/docs/support/)
describes the integration itself. A2A remains **Supported** and WebMCP remains
**Preview**. Payment adapters require explicit configuration.

## Upgrading AgentGate

**Upgrading a payment deployment to 4.4.1 or 1.4.1?** Drain previous
workers and review the [payment rollout steps](docs/migration.md) before
switching traffic. Package names and entry points stay the same.

These features are opt-in.

| TypeScript | Connect | What to enable |
| --- | --- | --- |
| 4.4 | 1.4 | [Measure search quality](docs/search-quality.md) from offline cases or an explicitly allowed local tool. |
| 4.3 | 1.3 | [Coordinate retries across routes](docs/transactions.md). Drain or migrate earlier attempts before switching writers. |
| 4.2 | 1.2 | [Test the same read-only operation three ways](docs/contract-testing.md). Supply isolated adapters and a state observer in your test suite. |
| 4.1 | 1.1 | [Count MCP operations](docs/mcp-analytics.md). Send the increments to your own monitoring system. |

**Moving from TypeScript 3.x?** Keep the npm package name, imports and
gateway URLs. The [4.0 migration guide](docs/migration.md#typescript-40-upgrade)
explains the behavior changes.

- **Shared state.** Drain outstanding work and stop every old writer,
  including background jobs, before switching a shared [journal or payment
  store](docs/migration.md#upgrading-shared-journals) or [approval store](docs/migration.md#upgrading-shared-approval-workers).
  Mixed journal versions can dispatch the same operation twice. Check custom
  stores for atomic `take`, `add` and `compareAndSet`.
- **Caller identity.** Review [principal IDs and ownership](docs/migration.md#identity-and-access)
  before reconnecting existing users. Test private tasks and scoped tools
  with two accounts.
- **Tool execution.** A timeout can reach the caller while a handler is
  still running. Honor cancellation and make writes idempotent. Check error
  results in HTTP and streaming clients.
- **Payments.** Follow the [payment upgrade checklist](docs/payments.md#upgrade-an-existing-integration)
  for outstanding MPP challenges, ACP pricing and delivery retries.

Upgrading an older deployment? Review the [earlier migration steps](docs/migration.md)
for explicit tool policies and renewed OAuth consent.

## Compatibility and operations

- [Configuration](https://github.com/bdbrown4/agentgate/blob/main/docs/config-reference.md) · [Extending AgentGate](https://github.com/bdbrown4/agentgate/blob/main/docs/extending.md)
- [Compatibility matrix](https://github.com/bdbrown4/agentgate/blob/main/docs/compatibility.md) · [Protocol upgrades](https://github.com/bdbrown4/agentgate/blob/main/docs/protocol-upgrades.md)
- [Deployment and recovery](https://github.com/bdbrown4/agentgate/blob/main/docs/deployment.md) · [Operations and reconciliation](https://github.com/bdbrown4/agentgate/blob/main/docs/operations.md) · [Support policy](https://github.com/bdbrown4/agentgate/blob/main/docs/support.md)
- [Troubleshooting](https://github.com/bdbrown4/agentgate/blob/main/docs/troubleshooting.md) · [Security reporting](https://github.com/bdbrown4/agentgate/blob/main/SECURITY.md)

## Examples and development

[When does WebMCP need a gateway?](https://bdbrown4.github.io/agentgate/examples/webmcp-search/)
compares two ways to search [Karandeep Singh’s blog](https://karandeepsingh.ca/).
His local WebMCP tool matched his [public MCP server](https://karandeepsingh.ca/mcp-server/) on eight searches.
Our standalone demo called that server through AgentGate. His live site does not run AgentGate.

Start with a [working application](examples/README.md), [run a demo](demo/README.md)
or [inspect the cross-language tests](connect/README.md).
The [repository layout](CONTRIBUTING.md#repository-layout) shows where each part lives.

The repository root is a private npm workspace. The TypeScript package
lives in `sdks/typescript`. Run these commands from the root to build and
test TypeScript. Each [native SDK](sdks/README.md) has its own build instructions.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run demo       # Small store on port 8787
npm run showcase   # Storefront and Agent Console on port 8789
```

[Contributing](https://github.com/bdbrown4/agentgate/blob/main/CONTRIBUTING.md) · [Governance](https://github.com/bdbrown4/agentgate/blob/main/GOVERNANCE.md) · [MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)
