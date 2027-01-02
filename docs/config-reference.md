# Configuration reference

This is the **TypeScript** configuration for `createAgentGateway(options)`.
Only `site` is required. [Compare each gateway setting](native-configuration.md) or [look up a public SDK symbol](language-reference.md).
A [portable project](native-cli.md) and a [standalone Connect configuration](connect.md#configuration-reference)
are separate JSON formats.
See the [TypeScript declarations](../sdks/typescript/src/types.ts) for options. `resolveOptions` and the individual protocol handlers provide the defaults.

```ts
import { createAgentGateway, defineConfig } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway(defineConfig({
  site: { name: 'Kitchen', url: 'https://kitchen.example' },
}));
```

`defineConfig` is identity: it only gives you IntelliSense and type errors in
your editor, and works in `agentgate.config.ts` for the CLI.

## site (required)

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `name` | `string` | - | Company name in llms.txt, ai-catalog.json and every card |
| `url` | `string` | - | Public base URL, e.g. `https://kitchen.example` |
| `description` | `string` | none | One line about what the site does |

## Top level

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `basePath` | `string` | `''` | Route prefix. Mount or rewrite root discovery paths if clients expect the AI Catalog and cards directly under `/.well-known/`. |
| `surfaces` | `{ llmsTxt?, aiCatalog?, a2a?, mcp? }` | all `true` | Turn individual surfaces off |
| `auth` | `AuthOptions` | none | API keys, OAuth, custom verifiers (below) |
| `rateLimit` | `RateLimitOptions \| false` | off | Per-identity request limit |
| `cors` | `{ origins?: string[], allowPrivateNetwork?: boolean }` | none | Browser access and optional private-network preflights |
| `exposeErrors` | `boolean` | `false` | Return raw error messages to clients |
| `mcpAnalytics` | `McpAnalytics` | off | [Count MCP operations](mcp-analytics.md) by UTC hour, protocol, source and outcome |
| `onEvent` | `(event: AuditEvent) => void` | none | Structured audit hook |
| `hooks` | `GatewayHooks` | none | `beforeToolCall` / `afterToolCall` around every tool call |
| `validator` | `(schema, value) => string \| null` | built-in subset | [Validate JSON Schema arguments and declared structured outputs](validation.md) |
| `state` | `StateStore` | `new MemoryStore()` | Gateway state including approvals. Configure OAuth, quota counters and A2A task stores separately. MCP sessions remain local. |
| `approvals` | `ApprovalOptions` | none | [Human approval gates](approver-integration.md). Set `approvals.pendingLimit` to a positive integer. The default is 10 pending requests per principal. |
| `access` | `{ requireExplicitPolicy?: boolean }` | `{ requireExplicitPolicy: true }` | Enforce tool access policies at registration |
| `mcp` | `McpHandlers` | none | Tools, resources, prompts (below) |
| `guides` | `{ agents?, agentsMarkdown?, llmsTxt?, facts? }` | off | Generated public guides at `/agents`, `/agents.md`, rich `/llms.txt` (see [guides.md](guides.md)) |
| `a2a` | `GatewayOptions['a2a']` | none | Skills and JSON-RPC handlers |
| `webMcp` | `GatewayOptions['webMcp']` | same-origin credentials, raw results | Browser transport for the generated script |
| `aiCatalog` | `{ specVersion?, entries? }` | `0.9` | Extra entries and a spec version override |

## auth

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `required` | `boolean` | `false` | Reject callers without a valid credential on protocol endpoints (`/mcp`, `/a2a`) |
| `keys` | `ApiKey[]` | `[]` | Each: `{ key, name?, scopes? }`. `'*'` scope means everything |
| `oauth` | `OAuthOptions` | none | Built-in OAuth 2.1 server (PKCE, dynamic registration, refresh rotation) |
| `verify` | `(token, req) => Principal \| undefined` | none | Your own bearer check, tried after keys and OAuth |
| `authenticators` | `Authenticator[]` | `[]` | Extra authenticators (JWT via JWKS, introspection, ...), tried in order |
| `audience` | `string \| string[]` | issuer URL | Resource URL(s) tokens must be bound to (RFC 8707/9728) |
| `authorizationServer` | `string \| string[]` | none | Your IdP, advertised in `/.well-known/oauth-protected-resource` |

`oauth` options: `issuer`, `accessTokenTtlMs` (1 hour), `refreshTokenTtlMs`
(30 days), `codeTtlMs` (5 minutes), `allowClientMetadataDocuments` (false -
client metadata documents are fetched only when a host opts in),
`fetch`, `onAuthorize`, `onRefresh`, `refreshFamilyTtlMs` (defaults to
`refreshTokenTtlMs`) and `allowWildcardScope` (false). A renewable custom
grant requires a stable subject from `onAuthorize` and an `onRefresh`
callback that confirms consent and permissions are still current.

Credentials are read from `Authorization: Bearer <token>` or `X-Api-Key`.

Set `auth.oauth.store` to [share OAuth records](oauth-state.md) across
instances. The default is private memory. With persistent storage use
`await gateway.oauth?.verifyAsync(token)` for direct verification.
The gateway handles this automatically.

`jwtAuthenticator` caches remote keys for ten minutes (`jwksCacheMs`).
An unknown key ID triggers an early refresh. Concurrent requests share the
fetch and `jwksRefreshCooldownMs` spaces early attempts by 30 seconds by
default. Inline key sets never trigger a fetch. If an early refresh fails,
requests can use keys until their original expiry. Tokens that specify a
key ID must match a key with that ID. Unresolved IDs are unauthorized.
An unavailable provider with no fresh cache still causes a provider error.
Each remote fetch has a five-second deadline (`jwksTimeoutMs`) and a
1 MiB decoded body limit (`jwksMaxBytes`). Concurrent callers share one
fetch. Failed attempts back off for one to five seconds, without extending
the key lifetime.

## rateLimit

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `windowMs` | `number` | `60000` | Fixed window length |
| `max` | `number` | `120` | Requests per window per key, verified identity or IP |
| `store` | `StateStore` | none | Shared counter: one quota across every instance sharing it |
| `trustProxy` | `boolean` | `false` | Trust `X-Forwarded-For` / `X-Real-IP` for the client IP |

`429` responses carry `Retry-After` and `X-RateLimit-*` headers.

Routes that authenticate callers share a quota across tokens for the same
verified identity, including OAuth grants for the same client and subject
or JWTs for the same issuer and subject. Static keys have separate quotas.
Anonymous requests and failed credentials each use a separate address
quota. Neither can spend a verified user's quota. The AI Catalog and public
connection card do not invoke external authenticators. The
[caller-specific tool card](troubleshooting.md#an-agent-gets-401)
resolves supplied credentials and can return 401.

Pass a trusted socket address to `gateway.handle(request, { remoteAddress })`
or configure a trusted proxy. Without an address, anonymous callers share
a fallback limit and failed credentials share a second limit. A verified
user still receives an individual quota. Verification consumes an in-flight
slot until the quota check completes. Per address the cap is the smaller
of `max` and 64, or 64 across requests with no address. Protect costly
custom verification with ingress limits and bounded timeouts.

Shared stores keep completed counts across instances. The in-flight limit
is per process. Simultaneous verifications on separate workers can start
before a shared increment lands. An accepted legacy MCP batch costs one
unit per entry, with a maximum of 256 entries. Quota is checked before
dispatch. With atomic `add` and `compareAndSet` the shared store reserves
the batch together. An older counter-only store increments one unit at a
time and may consume some of the window on a refused batch.

`GET /health` bypasses the quota store. For other requests the TypeScript
limiter uses a local cap on store failure or after 500 ms. During an outage
each worker has its own allowance, so the sum can exceed a shared limit.
Set an independent ingress limit for strict multi-worker budgets.

## cors

List additional browser origins in `cors.origins` as exact HTTP or HTTPS origins
such as `https://assistant.example`. A wildcard CORS grant still permits reads
of public documents but never authorizes additional MCP origins. Native clients
can omit Origin. Legacy private-network preflight approval requires
`allowPrivateNetwork: true` and an explicitly listed origin.
See [MCP requests from browsers and proxies](permissions.md#mcp-requests-from-browsers-and-proxies).

## mcp

`mcp: { serverInfo?, instructions?, allowedHosts?, serverCardUrl?, protocolVersions?, maxSessions?, maxSessionsPerPrincipal?, tools?, resources?, prompts?, jsonSchema? }`

- `serverInfo` - `{ name, version }` advertised in the handshake and cards.
- `maxSessions` limits older, session-based connections to 1,000 per worker
  by default. `maxSessionsPerPrincipal` defaults to 100. Anonymous callers
  share a group. Both limits require positive integers. See [gateway limits](native-configuration.md).
- `instructions` - public guidance for `initialize` and `server/discover`. Blank
  values fall back to a short message using `site.name`.
- `allowedHosts` - extra destination hosts, with a port if needed, such as
  `['api.shop.example', 'preview.shop.example:8443']`. The gateway accepts the
  host of `site.url` and loopback hosts by default. Configure browser origins
  separately under `cors`.
- `serverCardUrl` - the MCP connection card URL advertised by the AI Catalog.
  The default is the gateway's own `/mcp/server-card`. An absolute URL is
  used as supplied. A relative path such as `cards/mcp.json` keeps the
  gateway prefix. A leading slash resolves from the origin root.
- `protocolVersions` - extra revisions to serve, newest first, ahead of
  `MCP_PROTOCOL_VERSIONS`.
- `jsonSchema` - convert a Standard Schema input to JSON Schema for
  `tools/list` advertisement.

With `surfaces.mcp` and `surfaces.aiCatalog` enabled, the gateway serves
the same public connection card at `/mcp/server-card` and
`/.well-known/mcp/server-card.json`, even if `serverCardUrl` points to a
hosted copy. Both paths include `basePath`. The hyphenated
`/.well-known/mcp-server-card.json` lists the tools, resources and prompts
visible to the caller. Keep its response private. See
[public documents and counters](public-documents.md) for the route labels.

### Example tool definition

```ts
import type { McpTool } from '@bdbrown4/agentgate';

const searchProducts: McpTool = {
  name: 'search_products',            // unique, [a-zA-Z0-9_-], max 128
  title: 'Catalog search',           // optional: human label for UIs
  description: 'Search the catalog.',
  annotations: {                     // optional: MCP behavior hints
    readOnlyHint: true,              //   descriptive ONLY - never consulted by
    destructiveHint: false,         //   authorization, approval or scope logic
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: { type: 'object' },     // JSON Schema, or a Standard Schema (Zod, Valibot, ...)
  scopes: ['products:read'],           // for open access, replace this with public: true
  timeoutMs: 30_000,                  // optional: abort long calls
  handler: async (args, { principal, request, signal, progress }) => ({
    content: [{ type: 'text', text: '...' }],
    structuredContent: { /* optional machine-readable result */ },
    isError: false,
  }),
};
```

`title` and `annotations` are advertised in `tools/list` and the tool card.
Explicit `false` values are kept (they are meaningful hints).
Set [`outputSchema`](validation.md#structured-tool-results) to an object-root
JSON Schema to publish and validate successful `structuredContent` too.
Mark named output properties with `"x-agentgate-compact": "omit"` to
[generate a compact response option](efficiency.md#automatic-compact-responses).

A resource uses `{ uri, name, description?, mimeType?, scopes?, read }`. The
`read` callback returns `{ contents: [{ uri, mimeType?, text }] }`.
A prompt uses `{ name, description?, arguments?, scopes?, get }`. Its `get`
callback returns `{ messages: [...] }`. Omit `scopes` to keep the entry
public. Otherwise provide a nonempty list of required scopes.

## webMcp

Set `credentials: 'omit'` for public tools that should never send browser
cookies. The default `'same-origin'` allows credentials on same-origin calls.
With `result: 'raw'` the caller receives the MCP result. Choose
`result: 'structured'` when every handler returns an object in
`structuredContent`. Missing structured data or an error then rejects the call.

## a2a

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `skills` | `AgentSkill[]` | `[]` | Advertised on the Agent Card |
| `provider` | `{ organization, url }` | omitted | Service provider and public website |
| `documentationUrl` | `string` | omitted | Public client guide |
| `public` | `boolean` | omitted | Advertise anonymous access on an open, unscoped card. Authorization is still enforced separately. |
| `onMessage` | handler | none | `message/send` and `message/stream` |
| `onGetTask` | handler | built-in store | `tasks/get` |
| `onCancelTask` | handler | built-in store | `tasks/cancel` |
| `store` | `A2ATaskStore` | Process memory, up to 1,000 tasks | Supply `createStateTaskStore(state, { ttlSeconds: 86400 })` for shared tasks with a one-day expiry. The store needs atomic `add` and `compareAndSet`. |
| `scopes` | `string[]` | none | Required for message submission, streaming, task reads and cancellation |
| `taskOwner` | `(task) => string \| undefined` | principal id | Who may read or cancel a task |

Setting the top-level `state` alone leaves A2A tasks in memory. A shared
task store retains terminal tasks until expiry or explicit cleanup. If
you omit `ttlSeconds`, arrange your own [retention policy](multi-instance.md).

In `onMessage(message, ctx)`, `ctx.streaming` is true for `message/stream`
and `SendStreamingMessage`. Return an async iterable of events for those
methods. For `message/send` or `SendMessage` return one message or task
snapshot. Let the gateway persist the first task so it can bind the owner.
For a background worker, update the stored record atomically, preserve
its metadata, and stop when the task is canceled or otherwise terminal.

The optional `ctx.acceptedOutputModes` lists
the media types requested by the client in `params.configuration`. This
works with both A2A wire versions and with streaming. Your handler picks
the matching parts. For example, it can return `{ kind: 'data', data: quote }`
for `application/json` and `{ kind: 'text', text: summary }` for `text/plain`.
Use the skill's defaults if no preference is provided. These choices apply
to message content independently of HTTP response framing.

## access

`access.requireExplicitPolicy` defaults to `true` in 3.0. Each configured
or late-registered tool must declare `public: true` or at least one nonblank
scope. An undeclared tool raises `ConfigurationError` during registration.
Scoped tools and `auth.required: true` always require an identity source.

For a [2.x migration](permissions.md#migrating-from-2x), setting
`access: { requireExplicitPolicy: false }` temporarily permits undeclared
tools. `agentgate check` names these tools in warnings. Warnings alone
exit 0. A configuration error exits 1.

`agentgate init` writes a public sample catalog with explicit access enabled.
`agentgate init --guided` also enables explicit access. Choosing API key
protection in guided setup requires `AGENT_API_KEY` at startup and restricts
the starter tool to the `starter:read` scope.

## Adapters

Mount the same gateway anywhere Fetch requests go:

```ts
import { expressMiddleware } from '@bdbrown4/agentgate/express';
import { nextHandlers } from '@bdbrown4/agentgate/next';
import { nodeHandler } from '@bdbrown4/agentgate/node';
```

State stores:

```ts
import { createSqliteStore } from '@bdbrown4/agentgate/state/sqlite';
import { createPostgresStore } from '@bdbrown4/agentgate/state/postgres';
import { createRedisStore } from '@bdbrown4/agentgate/state/redis';
```

Each opens with your own client/connection (`node:sqlite` `DatabaseSync`, `pg`
`Pool`, `redis` client), so the core stays dependency-free.

### Redis key enumeration

`createRedisStore(client, { prefix: 'shop:' })` accepts node-redis or ioredis.
Use a distinct, nonempty namespace for each application. The default is
`agentgate:`. An empty namespace makes `clear()` apply to the entire database.

`list(prefix)` and `clear()` require `SCAN` support on custom clients. Both
interpret prefixes literally and scan incrementally. `list` returns sorted,
unique keys without the namespace. `clear` deletes at most 128 keys per
command. Neither operation takes a snapshot. Pause writes before clearing
a namespace if it must be empty when the operation returns.
