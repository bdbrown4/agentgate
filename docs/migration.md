# Upgrading AgentGate

## TypeScript 4.4.1 and Connect 1.4.1

Read-only gateways can upgrade in place. These steps apply to shared
payment stores. Keep the namespace, operation IDs and idempotency keys
unchanged throughout the rollout.

1. Pause new payment requests. Drain old workers, including queued jobs
   and reconciliation tasks. Keep a backup of the journal and receipts.
2. If you use AP2, allow at least 60 seconds after the last old worker
   stops writing. A temporary release marker from an older worker can
   otherwise transfer its expiry to a new consent claim. Updated workers
   reject that marker while it exists. Keep durable consent records.
3. Review interrupted attempts against the original processor before
   accepting retries. The upgrade cannot reconstruct expired evidence.
   If an earlier claim may have expired, verify its history before
   accepting the same mandate again.
4. Start the updated workers together. Reconcile any outstanding attempts
   with the original provider and key. Keep uncertain purchases blocked.
   A partial capture can appear in a receipt, but ACP requires the exact
   basket total before it creates an order. Investigate a mismatch before
   requesting another payment.

New workers keep payment terms while the result is uncertain. Account for
that retention in storage and privacy policies. Keep recovered receipts
and consent records through a rollback. An older worker can ignore the
new recovery rules, so pause writes before switching versions again.
See [payment recovery](payments.md#failure-runbook) and the
[checkout guide](native-checkout.md).

### Search quality in TypeScript 4.4 and Connect 1.4

[Doctor search quality](search-quality.md) is opt-in. Start with an
offline plan and captured results. Only allow a named search tool on a
trusted local server when you intend Doctor to execute it.

## TypeScript 4.3 and Connect 1.3

[Transaction contracts](transactions.md) add an opt-in journal and a separate
test runner. Existing payments, operations, handlers and discovery stay unchanged.
To protect an existing workflow, give all writers the same durable namespace,
purchase IDs and approved terms. Backfill or drain outstanding attempts before
switching traffic. An older worker that skips the claim can still dispatch.
Keep claims during rollback and reconcile pending payments before resuming.

## TypeScript 4.2 and Connect 1.2

[Read-only contract testing](contract-testing.md) is opt-in and runs in your test suite.
Existing gateways, discovery and Doctor commands keep their behavior.
No new production endpoints, state migrations or browser dependencies are required.
Supply the browser driver and application observer only in isolated tests.

## TypeScript 4.1 and Connect 1.1

[MCP connection analytics](mcp-analytics.md) is opt-in. Existing gateways keep their
current behavior. No store migration or new logging service is required. Continue
using HTTP counters for transport failures. Add a separate series for the new
operation events. Go applications should use named fields in `gateway.Options`.

## TypeScript 4.0 upgrade

This guide covers version `4.0.0` of [`@bdbrown4/agentgate`](https://www.npmjs.com/package/@bdbrown4/agentgate) and the Python, .NET, Go and Rust SDKs at `1.0.0`. The npm name, package imports, CLI name, TypeScript starter and gateway URLs stay the same. The major version reflects changes to identity, store requirements, approval decisions and payment validation. Plan the upgrade around the features you use.

| If you use | Before serving production traffic |
| --- | --- |
| Only public, read-only tools | Check the declared access policy, discovery documents, request limits and a representative tool call against a local deployment. |
| A shared operation journal, payments or approvals | Schedule a coordinated cutover. Stop all old writers before starting the first new one. |
| External identity providers, private tasks or scoped tools | Verify principal IDs and retained record ownership with separate test accounts in each tenant. |
| Federated services or an OpenAPI import | Recheck the target, imported parameters, access rules and credential handling with a test upstream. |
| A source checkout, local example or CI job | Point repository paths at `sdks/typescript`. Run `npm ci` and `npm run build` at the root, then `npm run pack:examples` before installing the examples. |

Each language has an independent gateway and Doctor. To evaluate one, see the [five-language comparison](https://bdbrown4.github.io/agentgate/docs/languages/) and [API mapping](language-reference.md). The `init --portable` starter writes a JSON project. A TypeScript configuration that imports application code still runs in TypeScript. Use an isolated copy of the data for a trial run.

### Upgrading shared journals

**Stop every 3.12.x worker that writes to a shared journal or payment store before starting any new worker.** This includes 3.12.2, background jobs, webhook handlers and reconciliation processes. An old worker and a new worker can each believe they own the same operation. A rolling upgrade can dispatch it twice even when both use the same key and database.

1. Pause incoming work and disable automatic retries. Stop issuing new MPP challenges. Let outstanding challenges expire, including those priced in a network-specific asset.
2. Drain active handlers. Reconcile payments against provider records. Preserve the original operation ID, key, terms and delivery evidence for any uncertain outcome. Keep unresolved work out of the automatic retry queue.
3. Stop all old writers and take a consistent backup of the namespace. Verify the store's atomic operations and the principal mapping on an isolated copy. Keep the namespace, key prefixes and trusted clock settings consistent across workers.
4. If records already use `operations:op:`, leave the keys in place. Only use [operations-migrate](operations.md) for the older unprefixed layout. Check dry-run counts, including skipped rows, and investigate damaged records before applying a migration.
5. Start the new workers together. Use a sandbox operation to check that a second worker can read the first worker's outcome without re-dispatching. Confirm that unknown outcomes remain held for reconciliation, then resume traffic.

**Rollback requires the same pause.** Stop all new writers, inspect every operation created or changed since the backup and reconcile provider outcomes first. Restoring a stale snapshot can forget a completed charge, spent budget or consumed approval. Keep the new journal available to reviewers until any unresolved work is settled.

### Identity and access

Introspection now binds the principal to the provider namespace and the kind of subject. User tokens must supply a stable `sub` or a unique, stable `username`. A reply with only `client_id` represents the application. Use distinct namespaces for distinct providers, and configure the same namespace on every worker. The default namespace is the exact endpoint string. Check both [the resulting principal IDs](native-identity.md) and provider credentials containing punctuation. Client ID and secret are form-encoded separately for HTTP Basic authentication.

Map old owners to new owners only when the application can verify the account and tenant independently. Check task ownership, approvals, quotas, payment records and any application rows keyed by `principal.id`. If a former application identity represented several people, retire the ambiguous grants and request fresh approval. Verify that two people using the same application cannot read or cancel each other's work.

Recheck scoped task access after a policy change, including terminal tasks and delegated work. A missing or inaccessible task produces the same response. For shared A2A tasks explicitly configure a [shared task store](multi-instance.md). OAuth refresh requests must name the correct resource. A rejected resource does not consume the token. A previously used token still triggers replay protection.

### Upgrading shared approval workers

For a site using `ApprovalGate` with shared persistent storage, use a coordinated upgrade. The value under `approval-pending:<principal>` changes from an integer to a map of approval IDs and expiry times in milliseconds. The separate approval records keep their IDs and deadlines. TypeScript now applies `approvals.pendingLimit` when configured on the gateway. It defaults to 10 pending requests per principal and accepts positive integers. Check for values previously configured but ignored. A [custom store](extending.md#stores) must supply atomic `add`, `compareAndSet` and `take` with `takeIsAtomic: true`.

1. Pause new approval requests. Allow in-flight creation and decision requests to finish. For older counters that already expired, wait out the longest configured pending lifetime or decide or withdraw all outstanding requests before cutover.
2. Take a consistent backup of the application’s namespace. Stop every older writer sharing that namespace, including background workers. Keep the same prefixes, principal identifiers, tenant values and store clocks.
3. Upgrade all writers together. On first use of a positive numeric counter, a worker lists the `approval:` keys, reads their current records and rebuilds the pending set for that principal. Allow for these extra reads on the first request. Subsequent changes use a conditional update. The bundled stores support the required atomic add, compare-and-set and take operations.
4. Test a repeated request, a decision from another worker and an expiry with a short-lived test principal. Confirm a second distinct request at the configured limit is refused. Resume traffic.

For a rollback, pause new writes again. Drain pending decisions while all new workers are still available. Stop the new workers and wait until the pending indexes expire before restarting old writers. Avoid restoring an old snapshot over newer grants, consumed approvals or payment outcomes. If preserving live in-flight state is essential, take a separate copy and reconcile it before routing work there.

### Check integration settings

- OpenAPI calls now target the final upstream URL and refuse redirects. Check operation-level parameter overrides and the headers supplied by your host. See [OpenAPI import](native-openapi.md).
- Verify custom connection card URLs under any non-root base path. Keep MCP request headers on the browser CORS allowlist. Use [Doctor](native-doctor.md) to compare anonymous and credentialed reports.
- Review [payment upgrades](payments.md#upgrade-an-existing-integration). In ACP, price exactly the requested items and quantities and include the selected fulfillment cost in the total. Read the [checkout and mandate profile](native-checkout.md) for the nested credential field and supported flat AP2 evidence. Keep merchant verification keys separate from holder keys.
- With MPP, `auth: true` requires a signed-in principal for both HTTP and MCP. Supplying a payment credential alone does not sign in the buyer. Verify the route's header, body, query and network binding and test [durable delivery](native-mpp.md).
- Check cap settings against the [spending limit format](native-payments.md#configure-spending-limits). Omit unused fields. Fix misspellings and explicit null values.
- Review [request limits](config-reference.md), proxy trust and MCP session capacity. Keep health probes separate from a real readiness check for storage and identity providers.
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

### Before upgrading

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

### Install and verify

```sh
npm install @bdbrown4/agentgate@3.0.0
npx @bdbrown4/agentgate check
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

### Response compatibility and rollback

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

The 2.0.0 release keeps the exported API from 1.0.0. Review visibility
and approval settings before upgrading. A configuration that previously
started without an approval service can now fail at startup.

## Behavior changes (review these)

1. **MCP discovery is per-caller.** In the published 1.0.0 artifact,
   `tools/list` and `/.well-known/mcp-server-card.json` listed every tool,
   including scoped ones, to anonymous callers (calling them was already
   refused). In 2.0.0 both use the same per-caller decision: anonymous callers
   see public tools only, and a key sees what it may call. A request with an
   invalid key gets a 401. In the upgrade test, anonymous callers could
   see the scoped `add_note` tool on 1.0.0. Only callers with the necessary
   scope could see it on 2.0.0.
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

The move from 1.0.0 to 2.0.0 needs no data migration. The state adapters
keep the same storage layout and write the same JSON values. The 2.0.0
release adds `compareAndSet`, `takeIsAtomic` and Redis and PostgreSQL
`getDel` support.

For a store written by 2.0.1, follow the
[operations journal upgrade](operations.md#storage-layout-and-upgrading-from-201)
before starting newer workers. The new journal uses a separate key
namespace. Stop all instances, take a backup and review the migration
dry run for your store before running it with `--apply`. Start only the
new version.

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
