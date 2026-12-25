# Upgrading AgentGate

## Moving from 3.12.x to the native gateway preview

The npm package keeps its name, imports, default TypeScript starter and existing gateway routes. Applications can keep running their current TypeScript gateway. To evaluate a gateway inside another application, start with [the five-language comparison](https://bdbrown4.github.io/agentgate/docs/languages/) and [the API mapping](language-reference.md). The optional `init --portable` starter writes a JSON project. A TypeScript configuration that imports application code still runs in TypeScript.

### Upgrading shared approval workers

For a site using `ApprovalGate` with shared persistent storage, use a coordinated upgrade. The value under `approval-pending:<principal>` changes from an integer to a map of approval IDs and expiry times in milliseconds. The separate approval records keep their IDs and deadlines.

1. Pause new approval requests. Allow in-flight creation and decision requests to finish. For older counters that already expired, wait out the longest configured pending lifetime or decide or withdraw all outstanding requests before cutover.
2. Take a consistent backup of the application’s namespace. Stop every older writer sharing that namespace, including background workers. Keep the same prefixes, principal identifiers, tenant values and store clocks.
3. Upgrade all writers together. On first use of a positive numeric counter, a worker lists the `approval:` keys, reads their current records and rebuilds the pending set for that principal. Allow for these extra reads on the first request. Subsequent changes use a conditional update. The bundled stores support the required atomic add, compare-and-set and take operations.
4. Test a repeated request, a decision from another worker and an expiry with a short-lived test principal. Confirm a second distinct request at the configured limit is refused. Resume traffic.

For a rollback, pause new writes again. Drain pending decisions while all new workers are still available. Stop the new workers and wait until the pending indexes expire before restarting old writers. Avoid restoring an old snapshot over newer grants, consumed approvals or payment outcomes. If preserving live in-flight state is essential, take a separate copy and reconcile it before routing work there.

### Check integration settings

- OpenAPI calls now target the final upstream URL and refuse redirects. Check operation-level parameter overrides and the headers supplied by your host. See [OpenAPI import](native-openapi.md).
- Verify custom connection card URLs under any non-root base path. Keep MCP request headers on the browser CORS allowlist. Use [Doctor](native-doctor.md) to compare anonymous and credentialed reports.
- For shared experimental ACP checkout, provide a store with atomic add and compare-and-set. For AP2 match the signed basket, holder, revision, precision and delegated constraints. For MPP check challenge binding, including the submitted body when a digest is required. Use sandbox credentials for [transaction recovery](native-payments.md#recover-from-an-interruption) and [paid resource delivery](native-mpp.md).
- If testing stdio, correct peers that send unmatched responses, blank protocol revisions or malformed notifications. Test a known executable first. An inspection lists capabilities without calling tools. Explicitly selected functional cases can invoke tools.

## Upgrade to 3.4

For an existing deployment, review these changes before moving traffic.
Applications using only public tools can skip the identity migration.

1. **Coordinate OAuth workers.** Drain the older built-in OAuth servers and
   resource servers together. Deploy all workers with matching store, issuer,
   scopes and hooks. Require fresh consent. Older codes and tokens cannot
   identify the approving account. See [shared OAuth state](oauth-state.md)
   for the rollout sequence and a typed hook example.
2. **Review record ownership.** Never assign historical client-owned tasks or
   approvals to the next person to sign in. Start fresh or migrate only
   where the application can establish the owner independently. For
   introspected credentials, migrate the old shared identifier to the
   appropriate [user or client identity](permissions.md) using verified
   records. A2A custom stores must return the principal ID as owner.
3. **Check renewals.** Use a stable account subject and `onRefresh` for
   renewable custom grants. Other hook approvals receive access tokens
   only. Serialize refresh requests. After a lost response, request fresh
   consent rather than reusing a consumed refresh token.
4. **Check clients and proxies.** Missing credentials produce 401 on required
   protocol routes even with only `auth.verify`. Hidden tools produce the
   unknown-tool error before validation. Supply a trusted remote address for
   anonymous rate limits. Inspect [quota behavior](config-reference.md#ratelimit).
5. **Review imported definitions.** Declare trusted annotation hints in your
   [federation policy](federation.md). Verify [pattern support](validation.md)
   against your schemas. Doctor accepts only public HTTPS destinations
   when following links across origins.

Verify a protected operation as two distinct users and check that each
can access only their own records. If a rollback is necessary, keep the
older authorization endpoints disabled until you can guarantee isolation.

## Migrating from 2.x to 3.0

**Declare access for every MCP tool.** AgentGate 3 rejects an undeclared
tool when the gateway starts or when a plugin registers it later. Existing
2.x applications that set `access.requireExplicitPolicy: true` are already
using this registration rule.

## Before upgrading

1. List tools from the config, plugins, OpenAPI operations and late
   registrations. Give each intentionally open tool `public: true` or
   specify the scopes required for a protected action. Empty scopes and
   `public: false` alone do not declare access.
2. For scoped tools, configure an identity source and verify that intended
   callers receive the required scopes. A scoped tool still needs an identity
   source during migration. For [OpenAPI imports](openapi.md), select the
   operations you want, then return scopes or explicitly mark each open
   operation using the new `public` callback. Scopes take precedence.
3. Try `access: { requireExplicitPolicy: true }` on your 2.x gateway first.
   Run your tests, including anonymous and authenticated listings. Check
   any late plugins and make sure every tool is accounted for.

## Install and verify

```sh
npm install @bdbrown4/agentgate@3.0.0
npx agentgate check
npm test
```

`agentgate check` loads your local configuration. On a gateway that cannot
start, correct the reported error and run the command again. To inventory
unclassified tools in a local 2.x configuration, temporarily set
`access: { requireExplicitPolicy: false }`. Run `agentgate check` to see the
names. Warnings are advisory. This option restores the old behavior for
undeclared tools, which may allow anonymous calls on open endpoints.
Remove it before deploying the migrated configuration. It does not relax
checks on malformed scopes or missing identity sources.

Both `init` paths create explicit policies and preserve existing files.
The protected guided starter expects `AGENT_API_KEY` and grants
`starter:read`. Replace the sample policy with the scopes your application
uses.

## Response compatibility and rollback

No tool gains a new argument just because you installed 3.0. If you opt in
with [compact annotations](efficiency.md#automatic-compact-responses),
AgentGate owns `responseMode` and expects a full structured result. Keep
manual formatting for existing tools with a custom `responseMode` or a
different output shape. Check the generated contract with both modes.

Run [Doctor](doctor.md) on the staged URL before switching traffic. The
upgrade needs no data conversion. To roll back, restore the previous
application and lockfile together. Retain explicit access declarations and
the 2.x strict setting. Revert features that depend on generated compact
schemas or the OpenAPI public callback when restoring 2.x.

The [support policy](support.md) lists protocol maturity and compatibility
commitments. Earlier migration notes follow for historical reference.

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
