# Migrating to the access-hardened release

These changes tighten what callers can see and what the gateway accepts at
startup. Existing tools and configs keep working unless noted.

## Behavior changes (no config change needed)

1. **MCP `tools/list` is per-caller.** It used to list every tool, even ones the
   caller could never call; `tools/call` was already enforced. Now it lists only
   tools the caller's scopes allow (`gateway.decideToolCall`). Tool calls with
   sufficient scopes are unchanged; clients that relied on discovering tools
   they cannot call should authenticate with the right scopes instead.
2. **Public discovery stops publishing private tool details.** `webmcp.js`
   registers only tools an anonymous browser could call, and
   `/.well-known/mcp-server-card.json` lists only public tools. Scoped tools are
   still reachable through `/mcp` with credentials.

## Startup validation (fails fast instead of at request time)

- A tool with `requiresApproval` but no `approvals` service is now a startup
  error - previously the approval check silently could not run.
- With `access: { requireExplicitPolicy: true }`, every tool must declare
  `public: true` or at least one scope, and any protected tool needs an identity
  source (`auth.keys`, `auth.verify`, `auth.authenticators` or `auth.oauth`).
  This option is off by default; turn it on for production gateways.
- Errors are `ConfigurationError`, thrown from `createAgentGateway`.

## Additions

- `GatewayOptions.access.requireExplicitPolicy`.
- `McpTool.public` - the explicit counterpart of `scopes`.
- `gateway.decideToolCall(principal, tool)` and `gateway.visibleTools(principal)`
  - the shared decision for MCP, A2A handlers and host-owned browser routes.
- `Principal.tenant` - optional tenant/account from the host verifier.
- `importOpenApiTools({ scopes: (op) => [...] })` - per-operation scopes for
  imported tools.
- `ConfigurationError` exported from the package root.

## Production checklist (see `examples/protected-production`)

1. Set `access.requireExplicitPolicy: true` and give every tool `public: true`
   or scopes.
2. Configure a real identity source; derive `id` and `tenant` server-side.
3. Enforce ownership in handlers (compare the record's owner/tenant to
   `ctx.principal`) - scopes alone do not make a tool multi-tenant safe.
4. Import upstream operations with an explicit allowlist, per-operation scopes
   and host-owned upstream credentials; never forward the agent's token.
5. Require approval for money-moving or destructive writes.
