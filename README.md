# agentgate

**The agent-consumer surface for your web app.** One install gives your site the
interfaces AI agents look for: `llms.txt`, an AI Catalog, an A2A agent endpoint,
an MCP server, a WebMCP browser script, plus API keys, scopes, rate limits,
CORS and an audit hook.

Zero runtime dependencies. Fetch API in, Fetch API out - runs on Node, Express,
Next.js, or anything that speaks `Request`/`Response`.

## What you get

| Surface | Path | What it does |
|---|---|---|
| llms.txt | `/llms.txt` | Markdown map of the site and its agent interfaces (llmstxt.org) |
| AI Catalog | `/.well-known/ai-catalog.json` | Typed index of everything you expose (ai-catalog.io, v0.9) |
| MCP server card | `/.well-known/mcp-server-card.json` | The tools/resources/prompts an agent can call |
| A2A agent card | `/.well-known/agent-card.json` (+ legacy `agent.json`) | Who your agent is and what skills it has |
| MCP | `POST /mcp` | JSON-RPC over Streamable HTTP: initialize, tools, resources, prompts |
| A2A | `POST /a2a` | JSON-RPC: `message/send`, `tasks/get`, `tasks/cancel` |
| WebMCP | `/webmcp.js` | Registers your tools with in-browser agents via `document.modelContext` (falling back to `navigator.modelContext`) |
| Health | `/health` | Liveness for your load balancer |

Every response also carries `Link: <.../ai-catalog.json>; rel="ai-catalog"`, so
an agent that hits any endpoint can find the catalog.

## Quick start

```bash
npm install @bdbrown4/agentgate
npx @bdbrown4/agentgate init      # writes agentgate.config.ts
```

Define your gateway:

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway({
  site: {
    name: 'Mentor Kitchen Supply',
    url: 'https://kitchen.example',
    description: 'Commercial kitchen supplies.',
  },

  auth: {
    required: true,
    keys: [{ key: process.env.AGENT_API_KEY!, name: 'acme', scopes: ['orders:read'] }],
  },
  rateLimit: { windowMs: 60_000, max: 120 },

  mcp: {
    tools: [{
      name: 'list_orders',
      description: 'List recent orders.',
      inputSchema: { type: 'object', properties: {} },
      scopes: ['orders:read'],
      handler: async (_args, { principal }) => ({
        content: [{ type: 'text', text: `orders for ${principal.name}` }],
      }),
    }],
  },

  a2a: {
    skills: [{ id: 'orders', name: 'Orders', description: 'Answer questions about orders.' }],
    onMessage: async (message) => ({
      kind: 'message',
      messageId: crypto.randomUUID(),
      role: 'agent',
      parts: [{ kind: 'text', text: 'On it.' }],
    }),
  },
});
```

### Mount it

**Express / Connect**

```ts
import { expressMiddleware } from '@bdbrown4/agentgate';
app.use(expressMiddleware(gateway));
```

**Next.js App Router** - `app/agent/[...path]/route.ts` (with `basePath: '/agent'`)

```ts
import { nextHandlers } from '@bdbrown4/agentgate';
import { gateway } from '@/agentgate';

const handlers = nextHandlers(gateway);
export const GET = handlers.GET;
export const POST = handlers.POST;
export const DELETE = handlers.DELETE;
export const OPTIONS = handlers.OPTIONS;
```

**node:http**

```ts
import { nodeHandler } from '@bdbrown4/agentgate';
createServer(nodeHandler(gateway)).listen(3000);
```

## Configuration

```ts
createAgentGateway({
  site: { name, url, description? },     // required: identity used in every document
  basePath?: string,                     // mount everything under a prefix
  surfaces?: { llmsTxt?, aiCatalog?, a2a?, mcp? }, // turn individual surfaces off
  auth?: { required?, keys?: [{ key, name?, scopes? }] },
  rateLimit?: { windowMs?, max? } | false,
  cors?: { origins?: string[] },          // default: '*'
  onEvent?: (event) => void,              // audit hook
  aiCatalog?: { specVersion?, entries? },
  mcp?: { serverInfo?, tools?, resources?, prompts? },
  a2a?: { skills?, onMessage?, onGetTask?, onCancelTask? },
});
```

## Security model

- **Keys** are compared by SHA-256 digest in constant time. `Authorization: Bearer <key>` or `X-Api-Key`.
- **Scopes** are per tool (`scopes: ['orders:read']`). A tool with scopes needs a key that carries them, even when `auth.required` is false.
- **Anonymous access**: no keys configured means open access (`'*'`). Keys configured but none presented means no scopes.
- **Rate limits** are per API key when one is presented, per client IP otherwise; `429` responses carry `Retry-After` and `X-RateLimit-*` headers.
- **Audit events** carry method, path, status, duration, tool and principal name - never the key itself.
- Discovery endpoints stay public so agents can find you; protocol endpoints (`/mcp`, `/a2a`) are what `auth.required` protects.

## Demo

```bash
npm run demo      # http://localhost:8787 - a small kitchen-supply store
npm run showcase  # http://localhost:8789 - the full app: storefront + Agent Console
npm run contextmax # http://localhost:8792 - whole-corpus agent (see below)
```

### Whole-corpus agent (built with SubQ Savant)

`demo/contextmax/` is a zero-RAG agent gateway: every question sends the
**entire corpus** - a whole site, repo or document set - to
[SubQ Savant](https://subq.ai) in a single request, so answers can span
documents that a retrieval pipeline would never return together. The gateway
still speaks the standard surfaces (`/mcp` with `ask_corpus` and
`corpus_stats`, `/a2a`, llms.txt, AI Catalog, WebMCP), and the CLI prints the
real `usage.prompt_tokens` for each question - the honest measure of how much
context the model actually saw.

```bash
CORPUS_ROOTS="path/to/site,path/to/repo" SUBQ_API_KEY=... npm run contextmax:ask -- "question"
```

See [`demo/contextmax/README.md`](demo/contextmax/README.md) for details.

The showcase is Mentor Kitchen Supply, a working storefront with an operator
console that exercises every surface live. It is also deployed to GitHub Pages
at <https://bdbrown4.github.io/agentgate/> - static hosting, so the gateway runs
entirely in the browser there (same code, Fetch in / Fetch out).

Its chat agent can run on a real model: set `SUBQ_API_KEY` for the server
(`brain.ts` speaks the OpenAI-compatible SubQ API and gives the agent the shop's
tools), or paste a key into the chat on the static site - there it stays in the
visitor's browser and never ships in the artifact. Replies stream token by token
(`POST /api/chat`, SSE), and for the static site a locked-down chat sidecar
(`demo/showcase/sidecar/`) can hold the key server-side instead: pinned model,
tool allowlist, capped tokens, per-client and daily budgets, origin allowlist.

Open it in a browser, then try:

```bash
curl -s http://localhost:8787/llms.txt
curl -s -X POST http://localhost:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{"query":"oil"}}}'
```

## Development

```bash
npm test          # node:test, TypeScript via type stripping
npm run typecheck # tsc --noEmit
npm run build     # tsc -> dist/
npm run demo
```

## Status

v0.2 - verified end to end. Implemented spec versions:
AI Catalog **0.9** (RC of v1.0), MCP **2025-06-18**, A2A agent card shape
**0.2.5**, A2A streaming + persisted tasks, MCP server-initiated SSE streams,
OAuth 2.1 (authorization code + PKCE, refresh rotation), WebMCP `registerTool`.

Adapters: Node, Express, Next.js. Examples live in `examples/`.
