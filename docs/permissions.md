# Permissions

Who may call which tool, and what an agent sees when they may not.

## The model in one paragraph

Every request resolves to a `Principal` (`id`, `name`, `scopes`,
`anonymous`, optional `tenant`). Every tool may declare `scopes` and/or
`public: true`. One shared decision - `gateway.decideToolCall(principal, tool)` -
decides every call, and `gateway.visibleTools(principal)` decides what appears
in `tools/list`, on the MCP card, in A2A and in WebMCP. There is no second,
surface-specific permission path.

## Principals

| Caller | `id` | scopes |
| --- | --- | --- |
| No credential, gateway open (no keys configured) | `anon` | `['*']` |
| No credential, keys configured | `anon` | `[]` |
| Valid API key | `key:<sha256-8>` | the key's `scopes`, or `['*']` when unset |
| OAuth client | `oauth:<clientId>` | granted scopes |
| Your `verify` / authenticators | whatever you return | whatever you return |

`name` is for humans in audit logs. Never key a security check on it - use `id`.

## Tool policy

- `scopes: ['orders:read']` - the caller needs every listed scope (or `'*'`).
- `public: true` - explicitly open to everyone, including anonymous callers.
- Neither - callable by anyone in the default lenient mode. With
  `access.requireExplicitPolicy: true` the gateway refuses to start until the
  tool declares one of the two.

`auth.required: true` only closes the protocol endpoints (`/mcp`, `/a2a`) to
callers with no credential at all. Per-tool scopes are the fine-grained control
and apply even when `auth.required` is false.

## Hiding vs refusing

Agents only see the tools they can call: `tools/list` is filtered per caller.
A direct call to a hidden tool is refused with an error that names the missing
scopes - it does not leak the tool's schema. With an empty tool list an agent
gets no tools, not a broken server.

## Startup validation

With `requireExplicitPolicy`:

- every tool must have `public: true` or non-empty `scopes`;
- if any tool is protected (or `auth.required` is set), at least one identity
  source must be configured (`keys`, `oauth`, `verify` or `authenticators`);
- the same rules apply to tools registered later through plugins.

```ts
createAgentGateway({
  site,
  access: { requireExplicitPolicy: true },
  auth: { keys: [{ key: process.env.AGENT_KEY!, scopes: ['orders:read'] }] },
  mcp: { tools: [{ name: 'list_orders', scopes: ['orders:read'], ... }] },
});
```

## Multi-tenant

Set `tenant` on the principal in your verifier. Approvals, A2A tasks and rate
limit keys can then be scoped per tenant; an approver from another tenant can
never decide an approval (see [approver-integration.md](approver-integration.md)).

## Testing your policy

`test/access-matrix.test.ts` in the repo is the executable version of this
document; `test/fixtures/quote-shop.ts` builds a small catalog to experiment
with. `npx agentgate check` reports tools that are protected but unreachable
(no identity source) before you deploy.
