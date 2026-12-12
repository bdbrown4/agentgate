# Migrating to 2.0.0

2.0.0 is a compatible upgrade from 1.0.0: no exported API was removed or
renamed, and existing configs keep working. The additions below are opt-in.

## Behavior changes (review these)

1. **MCP discovery is per-caller.** In the published 1.0.0 artifact,
   `tools/list` and `/.well-known/mcp-server-card.json` listed every tool,
   including scoped ones, to anonymous callers (calling them was already
   refused). In 2.0.0 both use the same per-caller decision: anonymous callers
   see public tools only, and a key sees what it may call. A request with a
   sent-but-invalid key gets a 401. Verified by the upgrade fixture
   (`C:/dev/agentgate-evidence/v2/upgrade-fixture`): anonymous `add_note` was
   listed on 1.0.0 and is hidden on 2.0.0; the keyed view is unchanged.
2. **A tool with `requiresApproval` and no approval service is a startup
   error.** The published 1.0.0 accepted that configuration; 2.0.0 throws
   `ConfigurationError: Tool "..." requires approval but no approval service is
   configured`. Correction: configure `approvals` backed by a state store whose
   `take()` is atomic (`takeIsAtomic`), e.g. SQLite, PostgreSQL or Redis.
3. **Audit sink appends are fsynced by default.** `examples/production`'s
   audit sink now fsyncs every append before returning "durable", so an event
   reported as durable survives a power loss, not just a process crash. If the
   disk cost matters, set `fsyncPerAppend: false`: records then survive a
   process crash but a power loss can lose the last appends (the checkpoint and
   generation files stay durable either way).

## Data and rollback

No data migration is needed. The state adapters keep the same table/database
layout; 2.0.0 adds methods (`compareAndSet`, `takeIsAtomic`, Redis/Postgres
`getDel`) but writes the same JSON values. The upgrade fixture was upgraded
1.0.0 -> 2.0.0, then downgraded back to 1.0.0, and the same journey passed on
both versions after each step (logs in the fixture directory).

## Additions

- `ToolPolicy` and `policyPresets` - ordered allow/ask/deny rules with
  `readOnly`, `askEveryTime`, `allowOnce`, `timeLimited`, `bounded` and
  `denied` presets, plus pause, resume, revoke, expiry, and shared or
  per-principal use limits.
- `demo/contextmax/reconcile` - a complete long-context workflow (strict
  corpus loader, one whole-corpus request, deterministic verification, a
  retrieval baseline, and an approval-gated follow-up action).

## Upgrading

```bash
npm install @bdbrown4/agentgate@2.0.0
```

If you consume the examples, `node scripts/pack-examples.mjs` repacks the
workspace and points both consumer fixtures at the exact artifact.

---

# Migrating to the access-hardened release (1.0.0)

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
