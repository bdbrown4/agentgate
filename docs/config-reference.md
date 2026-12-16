# Configuration reference

Every option `createAgentGateway(options)` accepts. Only `site` is required.
Types live in `src/types.ts`; defaults in `resolveOptions` and the surfaces.

```ts
import { createAgentGateway, defineConfig } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway(defineConfig({ /* ... */ }));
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
| `basePath` | `string` | `''` | Prefix every route is mounted under. `/.well-known` is always served at the root too |
| `surfaces` | `{ llmsTxt?, aiCatalog?, a2a?, mcp? }` | all `true` | Turn individual surfaces off |
| `auth` | `AuthOptions` | none | API keys, OAuth, custom verifiers (below) |
| `rateLimit` | `RateLimitOptions \| false` | off | Per-identity request limit |
| `cors` | `{ origins?: string[], allowPrivateNetwork?: boolean }` | none | Browser access and optional private-network preflights |
| `exposeErrors` | `boolean` | `false` | Return raw error messages to clients |
| `onEvent` | `(event: AuditEvent) => void` | none | Structured audit hook |
| `hooks` | `GatewayHooks` | none | `beforeToolCall` / `afterToolCall` around every tool call |
| `validator` | `(schema, value) => string \| null` | built-in subset | Validate plain JSON Schema arguments |
| `state` | `StateStore` | `new MemoryStore()` | Sessions, approvals, rate counters, A2A tasks |
| `approvals` | `ApprovalOptions` | none | Human approval gates (see approver-integration.md) |
| `access` | `{ requireExplicitPolicy?: boolean }` | `false` | Startup access-policy enforcement |
| `mcp` | `McpHandlers` | none | Tools, resources, prompts (below) |
| `guides` | `{ agents?, agentsMarkdown?, llmsTxt?, facts? }` | off | Generated public guides at `/agents`, `/agents.md`, rich `/llms.txt` (see [guides.md](guides.md)) |
| `a2a` | `A2AOptions` | none | Skills and JSON-RPC handlers |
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
`fetch`, `onAuthorize`, `allowWildcardScope` (false).

Credentials are read from `Authorization: Bearer <token>` or `X-Api-Key`.

## rateLimit

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `windowMs` | `number` | `60000` | Fixed window length |
| `max` | `number` | `120` | Requests per window per key/IP |
| `store` | `StateStore` | none | Shared counter: one quota across every instance sharing it |
| `trustProxy` | `boolean` | `false` | Trust `X-Forwarded-For` / `X-Real-IP` for the client IP |

`429` responses carry `Retry-After` and `X-RateLimit-*` headers.

## cors

List additional browser origins in `cors.origins` as exact HTTP or HTTPS origins
such as `https://assistant.example`. A wildcard CORS grant still permits reads
of public documents but never authorizes additional MCP origins. Native clients
can omit Origin. Legacy private-network preflight approval requires
`allowPrivateNetwork: true` and an explicitly listed origin.
See [MCP requests from browsers and proxies](permissions.md#mcp-requests-from-browsers-and-proxies).

## mcp

`mcp: { serverInfo?, instructions?, allowedHosts?, serverCardUrl?, protocolVersions?, tools?, resources?, prompts?, jsonSchema? }`

- `serverInfo` - `{ name, version }` advertised in the handshake and cards.
- `instructions` - public guidance for `initialize` and `server/discover`. Blank
  values fall back to a short message using `site.name`.
- `allowedHosts` - extra destination hosts, with a port if needed, such as
  `['api.shop.example', 'preview.shop.example:8443']`. The gateway accepts the
  host of `site.url` and loopback hosts by default. Configure browser origins
  separately under `cors`.
- `serverCardUrl` - where you publish the standard MCP connection card; the AI
  Catalog advertises it. Absolute, or relative to the gateway root. Default:
  the gateway's own card at `/mcp/server-card`.
- `protocolVersions` - extra revisions to serve, newest first, ahead of
  `MCP_PROTOCOL_VERSIONS`.
- `jsonSchema` - convert a Standard Schema input to JSON Schema for
  `tools/list` advertisement.

A tool:

```ts
{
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
}
```

`title` and `annotations` are advertised in `tools/list` and the tool card.
Explicit `false` values are kept (they are meaningful hints).

A resource: `{ uri, name?, description?, mimeType?, scopes?, handler }` where
the handler returns `{ contents: [{ uri, mimeType, text | blob }] }`.
A prompt: `{ name, description?, arguments?, scopes?, handler }` returning
`{ messages: [...] }`.

## a2a

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `skills` | `AgentSkill[]` | `[]` | Advertised on the Agent Card |
| `onMessage` | handler | none | `message/send` and `message/stream` |
| `onGetTask` | handler | built-in store | `tasks/get` |
| `onCancelTask` | handler | built-in store | `tasks/cancel` |
| `store` | `A2ATaskStore` | state-backed | Where tasks live |
| `scopes` | `string[]` | none | Required for `message/send` and `message/stream` |
| `taskOwner` | `(task) => string \| undefined` | principal id | Who may read or cancel a task |

## access

`access: { requireExplicitPolicy: true }` makes startup strict: every tool
must declare `public: true` or at least one scope, and a protected tool (or
`auth.required`) requires a configured identity source. Violations throw
`ConfigurationError` before the gateway serves a request. Off by default for
backward compatibility.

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
