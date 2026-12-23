# AgentGate

<a href="https://bdbrown4.github.io/agentgate/playground/">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="assets/agentgate-poster.png">
    <img src="assets/agentgate-demo.webp" width="1440" alt="AgentGate connects one bakery pricing function to MCP, WebMCP and A2A. Two sliced loaves cost $20. Open the playground.">
  </picture>
</a>

**$20 for two loaves of sourdough, both sliced.** On December 16, 2026,
an assistant started at the [Rustbelt Bakehouse homepage](https://rustbeltbakehouse.com/),
found the bakery’s tools and got this quote without signing in.

> **Original Sourdough Batard**, sliced · 2 × $10.00 · **$20.00 total**
>
> Pickup in Mentor, Ohio · Friday, January 8, 2027 · 3:30–6:30 p.m. ET

The quote reserved no inventory and charged nothing.

**Define your capabilities once. Expose them through the protocols agents already use.**

AgentGate is a TypeScript SDK for connecting AI agents to your application.
Keep one pricing function, whether a client asks for a quote through MCP,
a browser tool or an A2A message. You choose which operations to expose,
who can use them and when a person must approve. AgentGate handles discovery
and the protocols you enable.

[Compare protocol support](#protocol-adoption-policy) ·
[How we evaluate protocols](https://bdbrown4.github.io/agentgate/docs/protocol-adoption/)

[![npm version](https://img.shields.io/npm/v/%40bdbrown4%2Fagentgate)](https://www.npmjs.com/package/@bdbrown4/agentgate)
[Get AgentGate on npm](https://www.npmjs.com/package/@bdbrown4/agentgate) · [GitHub Packages mirror](https://github.com/bdbrown4/agentgate/packages)

**v3.10.0** · MIT · Zero runtime dependencies · Fetch API (`Request` → `Response`)
with Node, Express and Next.js adapters.

**Upgrading from before 3.4** — Built-in OAuth requires fresh consent. Coordinate the
cutover across workers and review saved ownership before reconnecting users.
Read the [upgrade checklist](https://bdbrown4.github.io/agentgate/docs/migration/)
and [OAuth migration guide](https://bdbrown4.github.io/agentgate/docs/oauth-state/).

[See the integration](https://github.com/bdbrown4/agentgate/blob/main/docs/rustbelt-bakehouse.md) ·
[Check your site](#check-a-site-before-installing) ·
[Install AgentGate](#1-install-and-try-a-local-gateway)

**Already running MCP servers or A2A agents?** [Federation](https://github.com/bdbrown4/agentgate/blob/main/docs/federation.md)
lets you expose selected tools and skills through the same gateway as your
local handlers. Keep inventory with one service, delegate pickup planning
to another and keep checkout in your application. In 3.2, use
[federation controls](https://github.com/bdbrown4/agentgate/blob/main/docs/federation.md#control-outbound-connections)
to restrict HTTPS destinations, monitor exchanges and stop new outbound
requests while local tools keep working.

**Upgrading from 2.x?** Every MCP tool now needs `public: true` or a
nonempty `scopes` list. Review the [migration steps](https://github.com/bdbrown4/agentgate/blob/main/docs/migration.md)
before upgrading. The [support policy](https://github.com/bdbrown4/agentgate/blob/main/docs/support.md)
lists stable APIs, supported protocol revisions and experimental integrations.

## Rustbelt Bakehouse in production

After connecting to the bakery’s MCP server, the assistant made three
read-only tool calls.

| Tool | What the assistant asked | What Rustbelt returned |
|---|---|---|
| `search_products` | Find the Original Sourdough Batard | A product ID, the $10 price and the option to slice it |
| `get_pickup_options` | When can I pick it up? | Available dates and local pickup windows |
| `quote_cart` | Price two loaves with `sliced: true` for January 8 | `totalCents: 2000`, `currency: "USD"` and a pickup window |

**Try a fresh quote.** Connect a Streamable HTTP MCP client to
`https://rustbeltbakehouse.com/mcp` and try this prompt.

> Can I get two Original Sourdough Batards, both sliced? Tell me the next
> available pickup time and the total. Stop at the quote.

Prices and dates can change. [Browse the bakery’s tools and ordering guide](https://rustbeltbakehouse.com/agents).

### What the bakery wired up

Rustbelt wrote a small `tool()` helper to turn a handler and an input schema
into a public MCP tool. Here’s the quote registration from its Next.js app,
with line breaks adjusted for readability.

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

`quoteInput` is Rustbelt’s JSON Schema. AgentGate validates the input. Rustbelt
checks for expired holds, then `quoteCart` reads Firestore to check stock,
slicing eligibility, prices and pickup rules. The bakery’s A2A pickup
skill calls the same function.

AgentGate’s `selectResponse` keeps the full quote by default. When a client
asks for `responseMode: "compact"`, Rustbelt’s `compactQuote` lists each item
once under its pickup date and leaves out photos. Both modes use the same
prices, discounts and pickup windows.

For simpler results, mark fields in `outputSchema` and AgentGate generates
the input option, both result schemas and guidance for agents.

```ts
const outputSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    priceCents: { type: 'integer' },
    image: { type: 'string', 'x-agentgate-compact': 'omit' },
  },
  required: ['title', 'priceCents', 'image'],
} as const;
```

With this schema, a client requesting `responseMode: "compact"` receives
the title and price. The handler always returns the full product.
[See the working example](https://github.com/bdbrown4/agentgate/blob/main/examples/public-catalog/gateway.ts).

Rustbelt registered **nine server tools** with AgentGate and
mounted them with `nextHandlers`. React loads
[`/webmcp.js`](https://rustbeltbakehouse.com/webmcp.js) on supported shopping
pages and adds **five WebMCP actions** for the visible cart, pickup selection
and checkout review. On an available product page, the browser also
discovers the `add_current_product` form from its HTML attributes.
An observer of JavaScript `registerTool` calls alone misses that form.
The shopper confirms the addition and approves payment on Stripe.

You can also declare an [output schema](https://github.com/bdbrown4/agentgate/blob/main/docs/validation.md#structured-tool-results)
so a client can check that a quote includes an integer total in cents.
An A2A handler can use [`a2aReplyParts(quote, ctx.acceptedOutputModes)`](https://github.com/bdbrown4/agentgate/blob/main/docs/a2a-reply.md)
to return the requested representation. A client can set
`configuration.acceptedOutputModes` to `["application/json"]` for one
structured reply. MCP tools retain the text copy for compatible readers.

For storefronts, pass the merchant's public `description` on each
`CatalogProduct`. Both `catalogMenuJsonLd` and `catalogProductJsonLd`
include it on the product. Omit missing facts and pass only public fields.

[Walk through the integration](https://github.com/bdbrown4/agentgate/blob/main/docs/rustbelt-bakehouse.md)
to see the request, the response and where the bakery’s code takes over.

## Check a site before installing

[Run AgentGate Doctor in your browser](https://bdbrown4.github.io/agentgate/doctor/).
Enter a public HTTPS page you manage or select **Run live example** to try
the hosted catalog. See which discovery links a client can follow, what a
text reader sees and whether a client can list tools. No installation required.

For a private check, run the CLI with Node.js 22.6+ and npm. Replace the
example URL with your homepage.

```sh
npx @bdbrown4/agentgate doctor https://shop.example/
```

Doctor gives you [three MCP assessments](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#three-mcp-assessments)
in the terminal and with `--json`.

- **Machine-readable discovery** checks how a client can find your endpoint
  through metadata, HTTP links or a published card.
- **Text-only discoverability** checks whether the endpoint URL survives when
  a reader strips the HTML tags. Add `--front-door` to check your homepage’s
  negotiated Markdown too.
- **Connection readiness** shows whether Doctor could complete the MCP
  handshake and list tools with the credentials you supplied, or anonymously.

For example, a client can follow a link in `<head>` and connect successfully
while a reader that keeps only the page text misses the server entirely.
Putting the full MCP URL in the page text or its Markdown gives that reader
an address to show the user. The client may still require setup or approval.

**Doctor never invokes a business tool.** It compares the tool card against
`tools/list` for duplicate or missing names, schema differences and mismatched
annotations. If a tool offers full and compact responses, Doctor also
[warns](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#compact-response-guidance)
when agents have to read its parameter schema to discover compact mode.

Discovery makes a site eligible for consideration. An assistant can still pick
another business. To measure use, track actual tool calls separately.

### Does your MCP server start from a command?

If your client config has a `command` and `args`, you can check that server
directly on your machine. Put the executable and its arguments after `--`.
For example, to check that a local server advertises `search`, run

```sh
npx @bdbrown4/agentgate@3.10.0 doctor --stdio --expect-tools search -- node ./server.mjs
```

Doctor negotiates MCP, follows every page of `tools/list` within its limits
and checks tool names, schema structure, descriptions and annotations.
Use `--json` before `--` for CI. A local server needs no public URL.

**Only start a command you trust.** The server runs with your permissions.
Startup can download software or change files even though Doctor sends
zero `tools/call` requests. See [local stdio checks](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md#check-a-local-stdio-server)
for environment variables, limits and older servers.

### What changed since you approved the server?

A server can update its tool card and `tools/list` together. Both might agree
today even though a checkout tool just changed its read-only hint. Use a
[reviewed baseline](https://bdbrown4.github.io/agentgate/docs/release-review/)
to catch that change without calling the tool.

```sh
npx @bdbrown4/agentgate@3.8.0 baseline capture https://shop.example/ --profile public --out candidate.json
# After independent review, keep the approved file on a protected branch.
npx @bdbrown4/agentgate@3.8.0 baseline compare https://shop.example/ --profile public --against approved.json --json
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
npx @bdbrown4/agentgate efficiency ./quote.json --max-bytes 4096 --json
```

The optional budget fails a CI check when the response exceeds it. The
[efficiency guide](https://github.com/bdbrown4/agentgate/blob/main/docs/efficiency.md)
shows how to offer a smaller response while preserving the default.

## 1. Install and try a local gateway

For interactive setup, replace `init` below with `init --guided`. Both versions
preserve an existing config file.

```sh
npm install @bdbrown4/agentgate
npx @bdbrown4/agentgate init
```

`init` creates `agentgate.config.ts` with a sample catalog and a
`search_products` tool. Set `site.name` and `site.url` in the file. For the
local server, use `http://127.0.0.1:3000`. Node versions that require a flag
to load TypeScript configs need `--experimental-strip-types`.

```sh
npx @bdbrown4/agentgate check
npx @bdbrown4/agentgate serve
```

Connect an MCP client to `http://127.0.0.1:3000/mcp`. Ask for a product
search or open `http://127.0.0.1:3000/llms.txt` to see the discovery document.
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

Use the adapter for your framework. A Fetch-based application can pass the
request to `gateway.handle(request)` and return the resulting `Response`.

### Express or Connect

```ts
import { expressMiddleware } from '@bdbrown4/agentgate';
import { gateway } from './agentgate.config.ts';

app.use(expressMiddleware(gateway));
```

### Next.js App Router

Set `basePath: '/agent'` on the gateway and put this handler in
`app/agent/[...path]/route.ts`. The MCP endpoint becomes `/agent/mcp`.

```ts
import { nextHandlers } from '@bdbrown4/agentgate';
import { gateway } from '@/agentgate.config';

const handlers = nextHandlers(gateway);
export const GET = handlers.GET;
export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
export const OPTIONS = handlers.OPTIONS;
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
  Mark intentionally open tools `public: true`. AgentGate 3 rejects tools
  without an explicit policy at startup and during plugin registration.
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
[sample storefront](https://bdbrown4.github.io/agentgate/demo/) with the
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
- [Storefront integration](https://github.com/bdbrown4/agentgate/blob/main/docs/storefront.md) shows catalog JSON-LD, optional inventory counts and an editable WebMCP form.
- [Public documents](https://github.com/bdbrown4/agentgate/blob/main/docs/public-documents.md) explains cross-origin reads, content preferences and request counts.

## Optional integrations

| Capability | When to use it |
|---|---|
| [OAuth and custom identity](https://github.com/bdbrown4/agentgate/blob/main/docs/config-reference.md) | Connect your identity system. Use [shared OAuth storage](https://github.com/bdbrown4/agentgate/blob/main/docs/oauth-state.md) to register and redeem grants across instances. |
| [Tool validation](https://github.com/bdbrown4/agentgate/blob/main/docs/validation.md) | Check tool inputs and structured outputs, review the built-in JSON Schema subset or supply a validator. |
| [State stores](https://github.com/bdbrown4/agentgate/blob/main/docs/multi-instance.md) | Start with in-memory state. Select `/state/redis`, `/state/postgres` or `/state/sqlite` when you need an adapter. |
| [Payments (experimental)](https://github.com/bdbrown4/agentgate/blob/main/docs/payments.md) | Import `@bdbrown4/agentgate/payments` only when you need payment orchestration. Your provider handles settlement. The guide lists supported roles and limits for AP2, ACP and MPP. |
| [OpenAPI import](https://github.com/bdbrown4/agentgate/blob/main/docs/openapi.md) | Map selected operations in an existing API to tools. |
| [MCP and A2A federation](https://github.com/bdbrown4/agentgate/blob/main/docs/federation.md) | Import selected tools, delegate messages and track remote tasks through `@bdbrown4/agentgate/federation`. |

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
| AP2 | Experimental | Merchant verification of checkout and payment mandates, v0.2. |
| MPP | Experimental | One-time charges for HTTP resources and MCP tools. |

The [adoption guide](https://bdbrown4.github.io/agentgate/docs/protocol-adoption/)
explains the evidence and limits for each entry. [SDK maturity](https://bdbrown4.github.io/agentgate/docs/support/)
describes the integration itself. A2A remains **Supported** and WebMCP remains
**Preview**. Payment adapters require explicit configuration.

## Compatibility and operations

- [Configuration](https://github.com/bdbrown4/agentgate/blob/main/docs/config-reference.md) · [Extending AgentGate](https://github.com/bdbrown4/agentgate/blob/main/docs/extending.md)
- [Compatibility matrix](https://github.com/bdbrown4/agentgate/blob/main/docs/compatibility.md) · [Protocol upgrades](https://github.com/bdbrown4/agentgate/blob/main/docs/protocol-upgrades.md)
- [Deployment and recovery](https://github.com/bdbrown4/agentgate/blob/main/docs/deployment.md) · [Operations and reconciliation](https://github.com/bdbrown4/agentgate/blob/main/docs/operations.md) · [Migration notes](https://github.com/bdbrown4/agentgate/blob/main/docs/migration.md)
- [Troubleshooting](https://github.com/bdbrown4/agentgate/blob/main/docs/troubleshooting.md) · [Security reporting](https://github.com/bdbrown4/agentgate/blob/main/SECURITY.md)

## Examples and development

Start with the [Rustbelt Bakehouse production case study](https://github.com/bdbrown4/agentgate/blob/main/docs/rustbelt-bakehouse.md).
Visit the [documentation](https://bdbrown4.github.io/agentgate/docs/),
[API reference](https://bdbrown4.github.io/agentgate/reference/) and
[interactive playground](https://bdbrown4.github.io/agentgate/playground/).
For a sandbox, try the [Mentor Kitchen Supply storefront](https://bdbrown4.github.io/agentgate/demo/)
or read the [showcase instructions](https://github.com/bdbrown4/agentgate/blob/main/demo/showcase/README.md).
The static demo runs its gateway in the browser. The
[SubQ Savant demo](https://github.com/bdbrown4/agentgate/blob/main/demo/contextmax/README.md) includes the whole-corpus
workflow, offline replay, recorded results and project credits.

Run these commands from a source checkout.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run demo       # Small store on port 8787
npm run showcase   # Storefront and Agent Console on port 8789
```

[Contributing](https://github.com/bdbrown4/agentgate/blob/main/CONTRIBUTING.md) · [Governance](https://github.com/bdbrown4/agentgate/blob/main/GOVERNANCE.md) · [MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)
