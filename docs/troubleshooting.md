# Troubleshooting

Find your symptom, apply the fix.

## `agentgate check` reports problems

It prints each problem with the fix in the same line, and exits 1:

- `site.url is missing or the placeholder https://example.com` - set your real
  public URL. Agents resolve every link in your documents against it.
- `site.name is still the placeholder` - name the business.
- `auth.required is true but no API keys are configured` - add `auth.keys`
  (or OAuth / a verifier), or drop `required`.
- `no MCP tools are registered` - register at least one tool in `mcp.tools`;
  an empty surface gives agents nothing to call.
- `tool "x" has neither scopes nor public: true` - with
  `requireExplicitPolicy` every tool must choose.

## The gateway refuses to start (`ConfigurationError`)

`access.requireExplicitPolicy: true` is strict on purpose. The message names
the tool: give it `scopes` or `public: true`. If it says no identity source is
configured, add `auth.keys`, `auth.oauth`, `auth.verify` or
`auth.authenticators` - or set `auth.required: false` if the tool really is
public.

## An agent gets 401

- Protocol endpoints require a credential when `auth.required: true`. Send
  `Authorization: Bearer <key>` or `X-Api-Key: <key>`.
- Discovery endpoints (`llms.txt`, cards, `/.well-known/*`) stay public by
  design - a 401 there means something else (a proxy) is rejecting the request.
- With OAuth, check `WWW-Authenticate` - it points at the protected-resource
  metadata with the right authorization server.

## An agent gets 403 or "missing scopes"

The tool declares scopes the caller's key does not carry. Fix the key's
scopes or the tool's `scopes`. `tools/list` is filtered per caller, so a
missing tool is the same problem seen from the other side.

## 429 Too Many Requests

`rateLimit.max` per `windowMs` per key/IP. Check `Retry-After` and
`X-RateLimit-*`. If limits seem to reset too often behind a proxy, do **not**
blindly set `trustProxy` - only enable it when a proxy you control sets
`X-Forwarded-For`, or clients will rotate the header to get fresh buckets.

## The MCP client connects but sees no tools

Every tool was filtered out for that principal (scopes), or `surfaces.mcp`
is off. `tools/list` is per-caller by design.

## `404` on a path that should exist

- Paths are under `basePath` - `/mcp` becomes `/agent/mcp` with
  `basePath: '/agent'`.
- `/.well-known` documents are always served at the root as well.
- A2A lives at `/a2a`; the card at `/.well-known/agent-card.json` (legacy
  `agent.json` too).

## A2A client says the protocol version is unsupported

The gateway serves both lines: `A2A-Version: 1.x` gets the 1.0 card
(`supportedInterfaces`) and proto-JSON shapes, and a client that sends nothing
(or `0.x`) gets the 0.3 card and shapes. If a client still fails, check that it
reads the card from `/.well-known/agent-card.json` (legacy `agent.json` too)
and that any version header it sends is a version the card lists - see
[compatibility.md](compatibility.md).

## Tool calls hang

- Set `timeoutMs` on the tool: long calls are aborted with a signal you can
  pass to fetch/db calls.
- The handler receives `signal` - stop work when it fires.
- Streamable HTTP sessions can be kept alive by proxies; check your proxy's
  idle timeout.

## Errors say "internal error" with no detail

That is the default: `exposeErrors: false` keeps hosts, paths and credentials
out of client responses. Flip it only in development - the full error is in
your `onEvent` audit stream either way.

## Approvals never arrive

- `require` must match the tool name (`['*']` for all).
- `onRequest`/`channels` must actually deliver `request.url` to a human.
- The approval expires (`ttlMs`, default 5 minutes).
- If the store is down, protected MCP calls fail closed rather than running.

## The approval page answers 401

`authenticateApprover` is set and your session is not recognized - sign in
first (the page is navigation only; an agent credential is never enough).

## WebMCP does nothing in the browser

- Load `/webmcp.js` on the page (`<script src="/webmcp.js"></script>`).
- Cross-origin pages need `cors.origins` to include the page's origin.
- Only tools the current page's caller may use are registered.

## State disappears after a restart

`MemoryStore` is the default. Pass a shared `state` (sqlite/postgres/redis) -
see [deployment.md](deployment.md).

## `TypeError: ... does not provide an export named ...`

You are mixing ESM/CJS or importing a private module. Import only documented
entry points (`@bdbrown4/agentgate`, `/express`, `/next`, `/node`,
`/state/*`) - see [extending.md](extending.md).

## Still stuck?

Run the failing test first: `npm test` in the repo, or write a one-line repro
with `createAgentGateway` and `gateway.handle(new Request(...))` - the gateway
is Fetch in / Fetch out, so a repro needs no server.
