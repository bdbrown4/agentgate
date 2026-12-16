# AgentGate

**The agent-consumer surface for your web app.** One install gives your site the
interfaces AI agents look for: `llms.txt`, an AI Catalog, an A2A agent endpoint,
an MCP server, a WebMCP browser script, plus API keys, scopes, rate limits,
CORS and an audit hook.

Zero runtime dependencies. Fetch API in, Fetch API out - runs on Node, Express,
Next.js, or anything that speaks `Request`/`Response`.

- Release documented here: **v2.3.0**
- Runtime: Node 22.6+ (TypeScript stripped natively), or any Fetch-API runtime
- License: MIT

**Live demo:** <https://bdbrown4.github.io/agentgate/> - the Mentor Kitchen
Supply showcase (storefront, checkout, agent console) running on GitHub Pages.

![The Mentor Kitchen Supply showcase storefront](docs/showcase.png)

## What you get

| Surface | Path | What it does |
|---|---|---|
| llms.txt | `/llms.txt` | Markdown map of the site and its agent interfaces (llmstxt.org) |
| Agent guides | `/agents`, `/agents.md` (opt-in) | Generated HTML and Markdown guide to your public agent surface |
| AI Catalog | `/.well-known/ai-catalog.json` | Typed index of everything you expose (ai-catalog.io, v0.9) |
| MCP connection card | `/mcp/server-card` | Public, cacheable description of how to connect (SEP-2127) |
| MCP tool card | `/.well-known/mcp-server-card.json` | The tools/resources/prompts THIS caller can use |
| A2A agent card | `/.well-known/agent-card.json` (+ legacy `agent.json`) | Who your agent is and what skills it has |
| MCP | `POST /mcp` | JSON-RPC over Streamable HTTP: initialize, tools, resources, prompts |
| A2A | `POST /a2a` | JSON-RPC: `message/send`, `tasks/get`, `tasks/cancel` |
| WebMCP | `/webmcp.js` | Registers your tools with in-browser agents via `document.modelContext` (falling back to `navigator.modelContext`) |
| Health | `/health` | Liveness for your load balancer |

All paths are relative to `basePath` (default `/`). Every gateway response also
carries `Link: <.../ai-catalog.json>; rel="ai-catalog"` (plus `rel="mcp"`,
`rel="a2a"` and `rel="llms-txt"` for the surfaces you serve), so an agent that
hits any endpoint can find the rest. That header covers gateway responses only:
your own pages opt in with `agentDiscoveryHeaders` / `agentHeadTags` /
`agentNotice` (see [docs/guides.md](docs/guides.md)).

Being listed in a catalog is not the same as being chosen: an assistant that
discovers you may still pick another business for a task. Clear tool names,
honest descriptions and useful results are what actually get you selected.

## What a reader can see before JavaScript runs

In 2.2, give `agentHeadTags` and `agentDiscoveryHeaders` the same
`{ page: { markdownUrl: '/' } }` to advertise a Markdown version of the
homepage. Serve it with `markdownPage` from `@bdbrown4/agentgate/markdown`.
The host supplies public data and controls which pages participate.

- [HTML and Markdown](https://github.com/bdbrown4/agentgate/blob/main/docs/guides.md) covers negotiation, HEAD, discovery links, and token estimates.
- [Storefront example](https://github.com/bdbrown4/agentgate/blob/main/docs/storefront.md) uses catalog JSON-LD and an editable WebMCP form with manual submission.
- [Public documents](https://github.com/bdbrown4/agentgate/blob/main/docs/public-documents.md) covers anonymous cross-origin reads, content preferences, and request counts. Each feature is opt-in.

Verify your site with the optional [Doctor checks](https://github.com/bdbrown4/agentgate/blob/main/docs/doctor.md).

```sh
npx agentgate doctor https://shop.example/ --front-door --origin https://reader.example --json
```

## Five-minute start

```bash
npm install @bdbrown4/agentgate
npx agentgate init          # writes agentgate.config.ts with a working tool
npx agentgate check         # validates settings, interfaces and tools
npx agentgate serve         # http://127.0.0.1:3000
```

`agentgate --version` (or `agentgate version`) prints the installed version.

`init` ships a small product catalog and a `search_products` tool. Open the
config, set your real `site.name` and `site.url`, then point an MCP client at
`http://127.0.0.1:3000/mcp` and call the tool.

`check` before you ship:

```bash
npx agentgate check
# Mentor Kitchen Supply (https://kitchen.example)
# interfaces  mcp, a2a, llms.txt, ai-catalog
# ...
# No problems found.
```

Once it is deployed, check it from the outside:

```bash
npx agentgate doctor https://kitchen.example        # discovery, cards, MCP handshake
npx agentgate doctor https://kitchen.example --json # machine-readable report
```

## Library use

The CLI is a convenience; the gateway is a library:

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
    // Returned to all clients by initialize and server/discover. Keep this public.
    instructions: 'Use list_orders to look up recent orders before asking about an order number.',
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
  cors?: { origins?: string[] },          // default: none
  onEvent?: (event) => void,              // audit hook
  aiCatalog?: { specVersion?, entries? },
  guides?: { agents?, agentsMarkdown?, llmsTxt?, facts? }, // generated public guides, off by default
  mcp?: { serverInfo?, serverCardUrl?, protocolVersions?, tools?, resources?, prompts? },
  a2a?: { skills?, onMessage?, onGetTask?, onCancelTask? },
});
```

## Security model

- **Keys** are compared by SHA-256 digest in constant time. `Authorization: Bearer ...` or `X-Api-Key`.
- **Scopes** are per tool (`scopes: ['orders:read']`). A tool with scopes needs a key that carries them, even when `auth.required` is false.
- **Anonymous access**: no keys configured means open access (`'*'`); keys configured but none presented means no scopes. Mark a tool `public: true` when it is intentionally open.
- **Rate limits** are per API key when one is presented, per client IP otherwise; `429` responses carry `Retry-After` and `X-RateLimit-*` headers.
- **Audit events** carry method, path, status, duration, tool and principal name - never the key itself.
- **Tool annotations are descriptive only**: `readOnlyHint`, `destructiveHint` and friends are advertised to clients but never consulted by authorization, approval or scope decisions.
- **CORS** grants nothing by default; pass `cors: { origins: ['*'] }` to opt in.
- Discovery endpoints stay public so agents can find you; protocol endpoints (`/mcp`, `/a2a`) are what `auth.required` protects.
- **Downgrades are fenced**: `agentgate operations-migrate` refuses to migrate the operation journal back to the 2.0.1 keys (exit 3) while settled or unresolved operations are recorded, so a rollback cannot re-capture an already-paid order. Resolve or reconcile first - the command prints what blocks it.

## Protocols

| Protocol | Supported | Notes |
|---|---|---|
| MCP | `2026-07-28` (default), `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` | Streamable HTTP |
| A2A | `1.0` and legacy card `0.3.0` | JSON-RPC; `A2A-Version: 1.x` selects the 1.0 wire format |
| AI Catalog | `0.9` | spec version configurable |
| WebMCP | `registerTool` | in-browser |

See [docs/compatibility.md](docs/compatibility.md) for the tested matrix and
[docs/protocol-upgrades.md](docs/protocol-upgrades.md) for the upgrade policy.

## Demo

```bash
npm run demo      # http://localhost:8787 - a small kitchen-supply store
npm run showcase  # http://localhost:8789 - the full app: storefront + Agent Console
npm run contextmax # http://localhost:8792 - whole-corpus agent (see below)
node --experimental-strip-types demo/payments.ts  # payments: checkout, paid tool, invariants (synthetic, no money)
```

Try the MCP surface by hand:

```bash
curl -s http://localhost:8787/llms.txt
curl -s -X POST http://localhost:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{"query":"oil"}}}'
```

### The showcase (Mentor Kitchen Supply)

The showcase is Mentor Kitchen Supply, a working storefront with an operator
console that exercises every surface live. On the static site the gateway runs
entirely in the browser - same code, Fetch in / Fetch out.

Its chat agent can run on a real model: set `SUBQ_API_KEY` for the server
(`brain.ts` speaks the OpenAI-compatible SubQ API and gives the agent the shop's
tools), or paste a key into the chat on the static site - there it stays in the
visitor's browser and never ships in the artifact. Replies stream token by token
(`POST /api/chat`, SSE), and for the static site a locked-down chat sidecar
(`demo/showcase/sidecar/`) can hold the key server-side instead: pinned model,
tool allowlist, capped tokens, per-client and daily budgets, origin allowlist.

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

### Long-context reconciliation (one request, every document)

`demo/contextmax/reconcile/` is a complete long-context workflow, not a chat
toy: a customer asks to move a kayak reservation, and the answer depends on
facts spread across 41 documents (availability tables, superseding maintenance
memos, rate sheets, a stale quote, an inbox digest with an embedded
instruction). The entire corpus goes to Savant in **one** request; a strict
loader verifies every document against a manifest digest first, a deterministic
verifier recomputes every date and price, and the resulting change is executed
only through the gateway's approval gate - with a receipt, and a declined
attempt that leaves the reservation unchanged.

```bash
npm run contextmax:corpus     # regenerate the corpus + held-out answer key
npm run contextmax:reconcile  # live run (needs SUBQ_API_KEY)
npm run contextmax:replay     # offline replay of the newest recorded run
```

The recorded runs (`demo/contextmax/reconcile/runs/`) include a fair
comparison against a limited-context retrieval baseline on the same task: same
model, same output contract, 6,000-token BM25 retrieval vs. the whole corpus.
See [`demo/contextmax/reconcile/README.md`](demo/contextmax/reconcile/README.md)
and the demo scenes in `demo/contextmax/reconcile/demo/`.

## How this project uses SubQ Savant

AgentGate's 2.0.0 work - design decisions, code, tests, documentation, the
demo narrative and the long-context workflow - was built in one continuous
job by Francis (an agent running in Hermes) using **SubQ Savant**
(`subq-savant-1.4`) through the SubQ API. The prior 1.0.0 release and this
project's earlier history were also developed with Savant assistance; the
2.0.0 brief and the release decisions come from the owner. Third-party
work credited here: the MCP and A2A TypeScript SDKs, Express and Next.js
(for the adapters and examples), and the Redis and PostgreSQL clients used
by the state-store adapters and tests. The core package itself has zero
runtime dependencies.

**Reproducing the key request.** The decisive long-context request is the
reconciliation run: the complete 41-document corpus goes to Savant in one
inference.

```bash
npm run contextmax:corpus       # writes the corpus, manifest and held-out answer key
SUBQ_API_KEY=... npm run contextmax:reconcile   # one decisive request + one baseline request
npm run contextmax:replay      # offline replay of the recorded run - no key, no network
```

**What leaves the host.** Only the model request leaves the machine: the
synthetic corpus documents, the system prompt and the question are sent to
`https://api.subq.ai/v1/chat/completions`. The API key is read from the
environment, is never printed, and is never embedded in generated files, the
browser code or the npm artifact. The corpus is synthetic (a fictional
outfitter); no real customer data is involved. The answer key is computed
locally and never sent to the model. Everything else - loading, verification,
pricing, the approval gate - runs locally.

**Which measurements are real.** The run record
(`demo/contextmax/reconcile/runs/*.json`) stores the model ID, the API route,
the corpus digest and file count, the request counts, the provider-reported
`usage.prompt_tokens` / `usage.completion_tokens`, the locally measured
elapsed time, the verification summary and the outcome. Token figures labelled
"measured" come from the provider's response; the "~27k tokens" corpus figure
is an estimate from character counts and is labelled as such. Nothing in the
records is simulated except the scenario itself, which is clearly fictional.

## Documentation

- [Configuration reference](docs/config-reference.md) - every option
- [Agent guides and host-page discovery](docs/guides.md) - generated guides, Markdown negotiation, homepage helpers
- [AgentGate Doctor](docs/doctor.md) - probe a deployed site: checks, exit codes, bounds
- [Permissions](docs/permissions.md) - scopes, public tools, anonymous callers
- [Approver integration](docs/approver-integration.md) - human-in-the-loop
- [OpenAPI import](docs/openapi.md) - turn an OpenAPI document into tools
- [Extending AgentGate](docs/extending.md) - plugins, schemas, stores
- [Deployment and recovery](docs/deployment.md) - state stores, multi-instance
- [Compatibility matrix](docs/compatibility.md)
- [Payments (optional)](docs/payments.md) - AP2, ACP, MPP: roles, capability matrix, runbook
- [Migration notes](docs/migration.md) - store migrations and the `operations-migrate` CLI
- [Operations](docs/operations.md) - operation ids, retries, reconciliation
- [Troubleshooting](docs/troubleshooting.md) - by observed symptom
- [Contributing](CONTRIBUTING.md) - setup, ground rules, pull requests
- [Governance](GOVERNANCE.md) - decisions, releases, maintainers
- [Security policy](SECURITY.md) - how to report a vulnerability
- [What leaves your machine](docs/data-boundaries.md)

Adapters: Node, Express, Next.js. Examples live in `examples/`.

## Development

```bash
npm install
npm test           # node:test, TypeScript via type stripping
npm run typecheck  # tsc --noEmit
npm run build      # tsc -> dist/
npm run demo
```

## License

MIT
