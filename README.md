# AgentGate

Expose your web app's existing functions to AI assistants. Register a tool once
and AgentGate can advertise it through discovery documents, serve it over MCP
and register it in compatible browsers with WebMCP. Your app still owns the
business rules and the data each handler returns.

**v2.5.0** · MIT · Zero runtime dependencies · Fetch API (`Request` → `Response`)
with Node, Express and Next.js adapters.

## Check a site before installing

Run Doctor against your site from any directory with Node.js 22.6+ and npm.
Replace the example URL with your homepage.

```sh
npx @bdbrown4/agentgate doctor https://shop.example/
```

Doctor reads the initial HTML, follows discovery links, compares the advertised
cards, negotiates an MCP connection and lists tools. **It never invokes a
business tool.** The report shows which links a client could follow and where
it had to guess a conventional URL.

Discovery makes a site eligible for consideration. An assistant can still pick
another business. Doctor measures reachability and consistency. To measure use,
track actual tool calls separately.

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
  Mark intentionally open tools `public: true`. Under the default lenient
  policy, a tool with neither `public` nor `scopes` can also be called
  anonymously if the protocol endpoint is open. Set
  `access.requireExplicitPolicy: true` to reject undeclared tool policies at startup.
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
[Doctor reference](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md)

## What agents can discover

| Surface | Default path | Purpose |
|---|---|---|
| Site map | `/llms.txt` | Public Markdown guide to the site and tools |
| Agent guides | `/agents` and `/agents.md` | Optional HTML and Markdown guides |
| AI Catalog | `/.well-known/ai-catalog.json` | Typed discovery index |
| MCP connection card | `/mcp/server-card` | Public connection details (SEP-2127) |
| MCP tool card | `/.well-known/mcp-server-card.json` | Tools, resources and prompts visible to this caller |
| MCP | `POST /mcp` | Streamable HTTP with tools, resources and prompts |
| A2A card | `/.well-known/agent-card.json` | Agent identity and skills, also available at the legacy `/.well-known/agent.json` |
| A2A | `POST /a2a` | Send messages and manage tasks over JSON-RPC |
| WebMCP | `/webmcp.js` | Load this script to register browser tools via `document.modelContext` with a `navigator.modelContext` fallback |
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
| [Input validation](https://github.com/bdbrown4/agentgate/blob/main/docs/validation.md) | Check the built-in JSON Schema subset and upgrade notes, or supply a validator. Describe Standard Schema tools consistently in MCP and WebMCP. |
| [State stores](https://github.com/bdbrown4/agentgate/blob/main/docs/multi-instance.md) | Start with in-memory state. Select `/state/redis`, `/state/postgres` or `/state/sqlite` when you need an adapter. |
| [Payments](https://github.com/bdbrown4/agentgate/blob/main/docs/payments.md) | Import `@bdbrown4/agentgate/payments` only when you need payment orchestration. Your provider handles settlement. The guide lists supported roles and limits for AP2, ACP and MPP. |
| [OpenAPI import](https://github.com/bdbrown4/agentgate/blob/main/docs/openapi.md) | Map selected operations in an existing API to tools. |

## Compatibility and operations

| Protocol | Supported versions or API |
|---|---|
| MCP | `2026-07-28` (default), `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` |
| A2A | `1.0` and legacy card `0.3.0` |
| AI Catalog | `0.9` by default |
| WebMCP | `registerTool` in compatible browsers |

- [Configuration](https://github.com/bdbrown4/agentgate/blob/main/docs/config-reference.md) · [Extending AgentGate](https://github.com/bdbrown4/agentgate/blob/main/docs/extending.md)
- [Compatibility matrix](https://github.com/bdbrown4/agentgate/blob/main/docs/compatibility.md) · [Protocol upgrades](https://github.com/bdbrown4/agentgate/blob/main/docs/protocol-upgrades.md)
- [Deployment and recovery](https://github.com/bdbrown4/agentgate/blob/main/docs/deployment.md) · [Operations and reconciliation](https://github.com/bdbrown4/agentgate/blob/main/docs/operations.md) · [Migration notes](https://github.com/bdbrown4/agentgate/blob/main/docs/migration.md)
- [Troubleshooting](https://github.com/bdbrown4/agentgate/blob/main/docs/troubleshooting.md) · [Security reporting](https://github.com/bdbrown4/agentgate/blob/main/SECURITY.md)

## Examples and development

Try the [live Mentor Kitchen Supply storefront](https://bdbrown4.github.io/agentgate/)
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
