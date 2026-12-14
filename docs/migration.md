# Migrating to 2.0.1

2.0.1 is a security patch: no exported API was removed or renamed. Several
defaults and refusals are stricter, so review the list even though configs
keep working.

## Behavior changes (review these)

1. **Payments require an identified, independent approver.** A grant with no
   identified approver - or one issued by the requester - authorizes nothing,
   and a fresh approval is requested. `ApprovalGate.decide()` refuses a state
   store without atomic `compareAndSet` instead of racing.
2. **AP2 credentials must expire.** A checkout/payment mandate or key-binding
   JWT without `exp` is rejected (`requireExp`). Issue mandates with an
   expiry.
3. **Client metadata documents (CIMD) are off by default.** Set
   `oauth.allowClientMetadataDocuments: true` to keep accepting a client_id
   that is an https URL. When enabled the fetch is bounded: https only, no
   redirects, a 5 s deadline, a 64 KiB size limit, public hosts only, and
   `oauth.clientMetadataHosts` narrows it to trusted hosts.
4. **Pending approvals are capped per principal** (`approvals.pendingLimit`,
   default 10). Identical requests still reuse one approval; an agent that
   piles up different ones is refused until some are decided.
5. **Budget reservations are strict about identity.** Reusing a reservation
   id with a different amount or operation is refused (it used to return the
   old hold), and budget transitions need a store with `compareAndSet`.
6. **An ACP Idempotency-Key is claimed atomically.** A key that is in
   flight - or whose worker crashed - answers 409 until the claim expires;
   a finished request replays its response. An unfinished attempt frees the
   key so a retry proceeds.
7. **MCP cancellation is scoped to the caller.** A `notifications/cancelled`
   only reaches the principal and session that issued the request.
8. **Redis conditional updates keep the remaining TTL.** `compareAndSet`
   without a ttl no longer clears an expiring key's lifetime.
9. **Approval decisions fail closed.** Without
   `approvals.authenticateApprover`, the approval page refuses to record a
   decision (401): the agent that requested the call also knows the link.
   Set `approvals.allowAnonymousDecisions: true` only for local development.
10. **Paid MPP requests are bound to their body.** A credential issued for
    one request payload does not pay for another, and a delivery that fails
    after acceptance is retried with the same credential - never charged
    twice - answering 502 with the receipt (or `refund_review`).
11. **Receipts and reconciliation require ownership.** A receipt is served
    only to the principal that owns it (403 otherwise, even when the journal
    entry has expired), and reconciling an unknown operation is a 404.
12. **A budget policy refuses unlisted currencies.** With any limit
    configured, an amount in a currency that has no limit is refused unless
    `allowUnconfiguredCurrencies: true` (it previously had no cap at all).
    Settled spend now counts for the whole window instead of vanishing with
    the hold's TTL.
13. **A dispatched payment consumes its policy use.** A bounded ToolPolicy
    rule (`calls: N`) now counts paid calls, and an `ask` decision with no
    approval channel configured is a refusal, not a pass.
14. **A simulated payment method refuses to run in production.**
    `NODE_ENV=production` with a `sandbox` method fails the payment unless
    the method sets `allowInProduction: true`.

## Data and rollback

No data migration is needed. The state adapters keep the same table/database
shapes. Rolling back to 2.0.0 is safe: 2.0.1 writes no new state format.

---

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

The operations journal is the exception from 2.0.1 onward: it moved to a
separate key namespace, so mixed-version operation is unsupported and an
upgrade is an exclusive cutover: stop every instance, back up the store, run
`npx agentgate operations-migrate --to op` (dry run, then `--apply`), start
the new version only - see "Storage layout and upgrading from 2.0.1" in
[operations.md](operations.md).

Rolling that journal back to 2.0.1 is refused (exit code 3, nothing written)
once the new version has created a payment: its owner-scoped payment keys,
receipt operation ids, unresolved outcomes and owners sharing one client key
have no 2.0.1 representation, and 2.0.1 would capture those purchases again.
The supported fallback is to stay on the new version, or to restore the
backup taken before the upgrade while every instance was stopped. The new
records are never deleted, so upgrading again later is safe.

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
