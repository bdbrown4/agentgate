# Mentor Kitchen Supply - the agentgate showcase

A real web application built on agentgate: a working storefront for a fictional
kitchen-supply shop, plus an Agent Console for the operator. It exists to show
what the package does when an ordinary web app adopts it - every agent surface
is mounted, live, and backed by the same in-memory data as the human UI.

Nothing is mocked. The console panels call the running gateway over HTTP, the
audit trail streams real request events, and the OAuth runner performs an actual
PKCE flow against the server.

## Run it

```sh
npm run showcase          # http://localhost:8789
npm run showcase:test     # boots the server on :8799 and vets every surface (39 checks)
```

Requires Node 22+ (uses `--experimental-strip-types`). No dependencies.

### Smart chat

The storefront chat runs a real tool-using model (`brain.ts` - SubQ Savant over
its OpenAI-compatible API) when an inference client is configured, and falls
back to keyword matching when it is not:

- **Server:** set `SUBQ_API_KEY` (optionally `SUBQ_BASE_URL`, `SUBQ_MODEL`) and
  the server holds the key - it never reaches the browser.
- **Static build (GitHub Pages):** there is no server to hold a key, so the chat
  panel offers "Use my SubQ key": the visitor pastes their own key, it stays in
  their browser (session storage, or local storage with *remember*), and the
  artifact ships with no key at all.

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

Then set `SIDECAR_URL` in `browser/main.ts` (or `SUBQ_SIDECAR_URL` for the Node
server) to its URL and rebuild the pages artifact.

The live demo's sidecar runs on Ben's PC (`dev-server.ts` with the key from the
environment), published over Tailscale Funnel at
`https://desktop-47ngaff-1.tailf6d0bf.ts.net` (`tailscale funnel --bg 8791`), with
a cloudflared quick tunnel as the second endpoint - `SIDECAR_URLS` in
`browser/main.ts` lists both and the page probes `/health` in order. Browsers on
the tailnet cannot use the funnel URL (the name resolves to the private tailnet
IP, and Chrome blocks public pages reaching private addresses), so they use the
tunnel. When nothing answers, the page falls back to keyword replies plus the
paste-a-key flow, so an outage degrades the demo instead of breaking it.

## On GitHub Pages

<https://bdbrown4.github.io/agentgate/> is the same app on static hosting, where
there is no Node server: the gateway runs inside the browser instead
(`browser/main.ts` installs a fetch interceptor and an EventSource shim, and the
same gateway code answers the same requests). `npm run pages:build` produces the
static artifact in `pages/out/`; the `pages` workflow deploys it. Open the site
with `?selftest` to run the in-browser checks (13 checks, results on
`window.__selftest`).

The browser build uses `browser/crypto-shim.ts` for SHA-256, byte comparisons
and Web Crypto randomness. The static demo disables approval signing and
remote OAuth client metadata retrieval. Build verification loads the compiled
gateway and lists public MCP tools without contacting a server.

## What's in the box

| Surface | Where | What it demonstrates |
| --- | --- | --- |
| Storefront | `/` | The human app - catalog, cart, orders, chat with the shop agent |
| Agent Console | `/console` | Every gateway surface, exercised live |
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

- **Storefront chat**: ask "Do you have olive oil?" - the page talks to the A2A
  endpoint, which answers from the catalog (with a model key, it reasons over
  the same tools in plain English instead). Send `/report` to watch a long task
  stream back its status updates.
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
