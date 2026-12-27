# Troubleshooting

Find your symptom, apply the fix.

## `agentgate check` reports problems

The check exits 1 when the config cannot load or a required setting is missing.

- `site.url is missing or the placeholder https://example.com` - set your real
  public URL. Agents resolve every link in your documents against it.
- `site.name is still the placeholder` - name the business.
- `Set AGENT_API_KEY` means guided setup generated a protected starter.
  Set the environment variable before loading the config.
- `no MCP tools are registered` means the config needs a tool in `mcp.tools`.

Warnings about v2 compatibility alone exit 0. Review every tool named in a
warning, declare its policy and remove `access.requireExplicitPolicy: false`.
Run the check again with the 3.0 default.

## The gateway refuses to start (`ConfigurationError`)

In 3.0 the gateway rejects a tool with no [access policy](permissions.md#tool-policy)
by default. For the named tool, declare the scopes a caller needs, such as
`scopes: ['orders:read']`. Choose `public: true` for a tool everyone can use.
Check imported tools and plugin registrations too.

If the message says no identity source is configured, add `auth.keys`,
`auth.oauth`, `auth.verify` or `auth.authenticators`. A scoped tool still
requires an identity source when `auth.required` is false.

## An agent gets 401

- Protocol endpoints require a credential when `auth.required: true`. Send
  `Authorization: Bearer <key>` or `X-Api-Key: <key>`.
- Discovery endpoints (`llms.txt`, cards, `/.well-known/*`) stay public by
  design - a 401 there means something else (a proxy) is rejecting the request.
- With OAuth, check `WWW-Authenticate` - it points at the protected-resource
  metadata with the right authorization server.

## The MCP endpoint returns HTTP 403

Check the request’s Host and Origin against the [MCP transport settings](permissions.md#mcp-requests-from-browsers-and-proxies).
The gateway can reject a request before it reaches a tool. If a reverse proxy
handles the request, check its routing and forwarding rules too.

## A tool is missing or a call returns “Unknown tool”

Check the registered name, then run `tools/list` with the same credentials.
Compare the caller’s granted scopes with the [tool policy](permissions.md#tool-policy)
on the server. A hidden tool and an unregistered tool both return JSON-RPC
error `-32602` with `Unknown tool: <name>`. The error omits the required scopes.

## 429 Too Many Requests

`rateLimit.max` per `windowMs` per key/IP. Check `Retry-After` and
`X-RateLimit-*`. If limits seem to reset too often behind a proxy, do **not**
blindly set `trustProxy` - only enable it when a proxy you control sets
`X-Forwarded-For`, or clients will rotate the header to get fresh buckets.

## The MCP client connects but sees no tools

Every tool was filtered out for that principal (scopes), or `surfaces.mcp`
is off. `tools/list` is per-caller by design.

## Doctor passes but no one seems to call my tools

A website check can find the endpoint and list its tools. A client may
still require manual configuration or approval. [Compare a direct connection
with a homepage-only run](https://bdbrown4.github.io/agentgate/docs/discovery/#check-what-a-client-actually-does)
using the same task in fresh sessions.

Check [MCP operation counts](mcp-analytics.md) for `tools/list` and
`tools/call` separately. Exclude known probes and tests. A successful
listing can be empty, and a successful call can report that an item is
unavailable. Check your own business records for completed orders.

## The quote is correct but a read-only test fails

Read the [failure stage](contract-testing.md#read-a-failure). A
`webmcp/state` failure means the observer detected a change around the
browser call. Compare the before and after records in your isolated fixture.
Include stock holds and payment attempts, and keep unrelated request
counters outside the snapshot. The runner stops on a mismatch and cannot
undo a write.

## A checkout is still running after a timeout

Check the original [transaction claim](transactions.md#decide-which-requests-are-the-same).
Verify current permission and the approved terms, then look up the stored
route and provider key. If the evidence is inconclusive, keep `running`
or `unknown` and queue reconciliation. Changing the purchase ID or
clearing the claim can admit a duplicate payment.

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

Keep `exposeErrors: false` in production. For unexpected exceptions, check
your server logs in a private environment. The TypeScript `onEvent` audit
hook reports metadata and outcome. It omits the exception text. Review
any error messages your own handlers deliberately return to callers.

## Approvals never arrive

- `require` must match the tool name (`['*']` for all).
- `onRequest`/`channels` must actually deliver `request.url` to a human.
- The approval expires (`ttlMs`, default 5 minutes).
- If the store is down, protected MCP calls fail closed rather than running.

## The approval page answers 401

`authenticateApprover` is set and your session is not recognized - sign in
first (the page is navigation only; an agent credential is never enough).

## WebMCP does nothing in the browser

- A static page can load `<script defer src="/webmcp.js"></script>`.
  When using [`loadWebMcp`](storefront.md#load-browser-tools), first check
  for a [supported registration API](https://bdbrown4.github.io/agentgate/docs/webmcp/#how-the-loader-chooses-a-browser-api).
  Without one the loader skips the script request.
- Check the page’s tool allowlist and the caller’s permissions. For a
  cross-origin page, check `cors.origins` on the gateway.
- Inspect a declarative form’s `toolname` and fields in the rendered page.
  The form can be available without a JavaScript `registerTool` call.

## State disappears after a restart

`MemoryStore` is process-local. Check the store assigned to each feature
in the [state inventory](multi-instance.md#state-inventory). In particular,
configure OAuth and shared A2A tasks explicitly. MCP snapshots reset when
the worker restarts. For durable totals, export callback increments to your
own monitoring system.

## `TypeError: ... does not provide an export named ...`

Check the installed version, module format and
[public entry points](language-reference.md#typescript-entry-points).
TypeScript exports
`createMcpAnalytics` from `@bdbrown4/agentgate/traffic`, the two contract
runners from `@bdbrown4/agentgate/testing` and `TransactionJournal` from
`@bdbrown4/agentgate/transactions`.

## Still stuck?

Run the failing test first: `npm test` in the repo, or write a one-line repro
with `createAgentGateway` and `gateway.handle(new Request(...))` - the gateway
is Fetch in / Fetch out, so a repro needs no server.
