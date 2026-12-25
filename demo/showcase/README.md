# Mentor Kitchen Supply, the AgentGate showcase

The shop has 12 fictional products. Choose where to try them.

- **Your MCP client** can connect to `https://agentgate-mentor-catalog.vercel.app/mcp`
  over Streamable HTTP without a key. The [hosted catalog](https://agentgate-mentor-catalog.vercel.app/)
  offers `search_products`, `get_product` and `list_categories` with fixed inventory.
- **The [storefront](https://bdbrown4.github.io/agentgate/demo/) and
  [Agent Console](https://bdbrown4.github.io/agentgate/demo/console.html)**
  run inside your browser tab. Try sample roles, quotes and simulated checkout.
- **The [local shop](#connect-an-mcp-client-locally)** lets the browser and
  an external client work with the same in-memory orders and inventory.

The browser's
[sample MCP card](https://bdbrown4.github.io/agentgate/demo/example-mcp-server-card.json)
uses `shop.example.invalid` for in-tab requests. For the public endpoint,
see the [remote catalog guide](../hosted/README.md).

## Connect an MCP client locally

Clone the repository and run these commands from its root with Node 22.6 or later.

```sh
npm ci
npm run showcase
```

Leave the server running. On the same machine, set your client's transport to
Streamable HTTP and its URL to `http://localhost:8789/mcp`. List the public
tools without a key and try `get_product` with `{"id":"olive-oil"}`. Compare
the result with the [local storefront](http://localhost:8789/). The local
console and client use the same in-memory shop. Keep this demo on a trusted
development machine because it includes sample keys and a simulated checkout.

Run `npm run showcase:test` to exercise a separate test server on port 8799.

### Smart chat

The storefront chat runs a real tool-using model (`brain.ts` - SubQ Savant over
its OpenAI-compatible API) when an inference client is configured, and falls
back to keyword matching when it is not:

- **Server:** set `SUBQ_API_KEY` (optionally `SUBQ_BASE_URL`, `SUBQ_MODEL`) and
  the server holds the key - it never reaches the browser.
- The GitHub Pages build uses local keyword matching by default. It ships
  without a model key or a configured chat proxy. Use the Node example
  to try a model with a key you control.

The agent gets three tools (`search_products`, `get_product`, `list_categories`)
through the same handlers the MCP surface exposes, remembers the conversation by
`contextId`, and has its own inference budget (8 model round-trips per minute,
tool rounds included) on top of the gateway's request rate limit - a chat that
hits either one says so politely instead of failing.

Replies stream: `POST /api/chat` answers with SSE frames of `{"token": "..."}`
as the model produces them, then `{"done": true, "text": "..."}`. The storefront
renders tokens as they arrive; `/report` still goes through A2A as a persisted
task.

### Chat sidecar

`sidecar/worker.ts` is a small proxy that lets the **static** site offer smart
chat without shipping a key: it holds `SUBQ_API_KEY` in its environment and the
browser calls it instead. It is a plain fetch handler (Cloudflare Workers, Deno
Deploy, or the bundled Node dev server), locked down for public use:

- the model is pinned and the tools are an allowlist with canonical schemas -
  a client cannot widen them or change the system prompt budget
- `max_tokens` is capped, conversations are size-checked, and oversized bodies
  are rejected
- per-client requests/minute and a daily budget are metered, with `429` +
  `retry-after` when spent
- CORS is an origin allowlist, upstream errors are opaque, and the response is
  re-emitted with only `role`/`content`/`tool_calls` - never the reasoning trace

Run it locally:

```sh
SUBQ_API_KEY=... node --experimental-strip-types demo/showcase/sidecar/dev-server.ts
```

Deploy it (Cloudflare Workers shown - `wrangler.toml` is included):

```sh
cd demo/showcase/sidecar
npx wrangler deploy
npx wrangler secret put SUBQ_API_KEY
```

For a self-hosted copy, add your own proxy to `SIDECAR_URLS` in
`browser/main.ts` and rebuild. The browser checks the configured proxies
in order. If none answers it falls back to keyword search.

## On GitHub Pages

<https://bdbrown4.github.io/agentgate/demo/> is the same app on static hosting, where
there is no Node server: the gateway runs inside the browser instead
(`browser/main.ts` installs a fetch interceptor and an EventSource shim, and the
same gateway code answers the same requests). Follow the
[site build instructions](../../site/README.md) to generate `site/out/demo/`.
The Pages workflow publishes it with the documentation. Open the storefront
with `?selftest` to run the in-browser checks (13 checks, results on
`window.__selftest`).

The browser build uses `browser/crypto-shim.ts` for SHA-256, byte comparisons
and Web Crypto randomness. The static demo disables approval signing and
remote OAuth client metadata retrieval. Build verification loads the compiled
gateway and lists public MCP tools without contacting a server.

### Inspect the storefront

[shop-page.ts](shop-page.ts) builds the initial product cards, prices and
checkout requirements from the same inventory as the shop API. It uses
`catalogMenuJsonLd` and `serializeJsonLd` for the offers. `webMcpForm`
describes the search form. You can review the query and press Search
without touching the cart.

On Pages, read the [sample catalog](https://bdbrown4.github.io/agentgate/demo/catalog.md)
or the [static AI catalog](https://bdbrown4.github.io/agentgate/demo/ai-catalog.json).
The Agent Console shows the browser gateway's own discovery documents.
Run the Node demo locally for a network MCP endpoint, HTTP discovery
headers and a Markdown response to `Accept: text/markdown` on the homepage.

With the Node demo running, check the initial HTML, the linked catalog
and the MCP connection in one pass from a second terminal.

```sh
node --experimental-strip-types sdks/typescript/src/cli.ts doctor http://localhost:8789/ --storefront --front-door
```

## Local HTTP routes

| Surface | Where | What it demonstrates |
| --- | --- | --- |
| Storefront | `/` | The human app - catalog, cart, orders, chat with the shop agent |
| Agent Console | `/console` | Exercise the gateway over local HTTP |
| `llms.txt` | `/llms.txt` | Machine-readable map of the site's agent surfaces |
| AI Catalog | `/.well-known/ai-catalog.json` | Discovery entrypoint, advertised with a `Link` header on every response |
| Agent Card | `/.well-known/agent-card.json` | A2A skills, capabilities, streaming support |
| MCP Server Card | `/.well-known/mcp-server-card.json` | Tool inventory for MCP clients |
| MCP | `/mcp` | JSON-RPC over streamable HTTP: tools, resources, prompts, SSE progress streams, sessions |
| A2A | `/a2a` | JSON-RPC: `message/send`, `message/stream`, persisted tasks, `tasks/get`, `tasks/cancel` |
| WebMCP | `/webmcp.js` | Registers the shop's tools with the browser's agent runtime (`document.modelContext`) |
| OAuth 2.1 | `/oauth/*` | Authorization code + PKCE (S256), refresh rotation, protected-resource metadata |
| Health | `/health` | Liveness with gateway metadata |

## Things to try

- **Storefront chat** uses keyword search by default. Ask “Do you have olive oil?”
  and then “Can I get a quote?” Follow the review link, edit the quantity and
  choose **Call tool** as the sample operator to run `create_quote`. For several
  products, add them to the cart and type “quote my cart”. A quote creates no order.
- **Restock report** runs an A2A task. Send `/report` to see status updates.
- **Console → MCP**: call `search_products`, or tick *stream progress* and call
  `restock_forecast` to see SSE `notifications/progress` events.
- **Console → MCP → scope demo**: switch to the public key and call
  `create_quote` - the gateway denies it because the key lacks `quotes:write`.
- **Console → OAuth 2.1**: run the six-step flow - register, authorize (PKCE),
  exchange, use the token on a scoped tool, refresh, replay the old refresh
  token (rejected).
- **Console → Rate limits**: fire 50 requests (half MCP, half A2A) - the
  gateway's 40-per-10s window answers 429s with `retry-after` and rate-limit
  headers, proving one bucket covers every protocol surface.
- **Console → Audit trail**: every gateway event appears live; tool calls, A2A
  messages and HTTP requests each land as a structured event (never credentials).

## Layout

- `gateway.ts` - the shop domain (catalog, quotes, orders, restock tasks, audit
  bus) and the agentgate configuration: keys, scopes, MCP tools, A2A skills,
  resources, prompts, rate limits, OAuth. Also wires the chat agent's brain.
- `brain.ts` - the tool-using chat loop (`ShopBrain`) and the SubQ inference
  client; fetch-only, so it runs under Node and in the browser unchanged.
- `server.ts` - a zero-dependency Node HTTP server: static storefront, shop API,
  SSE audit feed, OAuth flow runner, gateway mounted over its Fetch handler.
- `public/` - storefront and console (plain HTML/CSS/JS).
- `e2e.ts` - the vetting suite: boots the server and checks pages, every
  discovery document, MCP (sessions, tools, scopes, validation, progress
  streams, resources, prompts), A2A (messages, tasks, streaming, cancel), OAuth,
  orders, CORS, the audit trail and rate limiting.
