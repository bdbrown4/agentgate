# Deployment and recovery

This guide uses TypeScript option names. [Compare the five SDKs](native-configuration.md)
for the matching settings in Python, .NET, Go and Rust.

## Checklist

- [ ] Real `site.url` and `site.name` (`npx @bdbrown4/agentgate check` is clean)
- [ ] Decide whether the protocol endpoints require credentials. Configure keys, OAuth, a verifier or authenticators for `auth.required: true` and for any scoped tools.
- [ ] Declare scopes or `public: true` on every tool, including imports and plugins. Keep the 3.0 default of `access.requireExplicitPolicy: true` and resolve [migration warnings](permissions.md#migrating-from-2x).
- [ ] A shared `StateStore` when you run more than one instance
- [ ] `auth.oauth.store` set explicitly when built-in OAuth must work across workers or restarts
- [ ] `rateLimit.store` set to that store when the limit must be global
- [ ] `cors.origins` limited to the sites that actually need browser access
- [ ] `onEvent` wired to your log/metrics sink
- [ ] [MCP counters](mcp-analytics.md) configured if you need operation counts. Label known monitors and tests separately.
- [ ] [Read-only contracts](contract-testing.md) exercise each supported route against isolated business data.
- [ ] For shared writes, [test concurrent attempts and lost replies](transactions.md#test-a-purchase-across-protocols) before enabling the new route.
- [ ] Approvals with `authenticateApprover`, `separateRequester` and `csrfSecret`

## Stateless vs stateful

The gateway handles Fetch requests and responses. Configure a `StateStore`
for each feature whose records need to survive a restart or cross workers.

| State | Key | Used by |
| --- | --- | --- |
| Rate counters | `rate:<key>:<windowStart>` | Shared rate limits |
| OAuth clients, prior authorization markers, optional metadata cache, codes and tokens | `oauth:<issuerHash>:...` | Built-in OAuth via `auth.oauth.store` |
| Approvals | `approval:<id>`, `approval-match:...`, `approval-pending:<principal>` | Approval gates and per-principal pending limits |
| A2A tasks | `a2a:task:<id>` | `tasks/get` and `tasks/cancel` when `a2a.store` is configured for sharing |
| Payment journal | journal keys | Payment idempotency and recovery |
| Operation records | `operations:op:<id>` | Status and recovery for an individual operation |
| Transaction claims | `transactions:v1:<key>` | A shared decision for one effect across participating routes |

Built-in OAuth defaults to its own private `MemoryStore`, even when you set
top-level `state`. With this default, route every step of the OAuth flow and
requests using the issued tokens to the same worker. A restart loses those
records. Set `auth.oauth.store` on each worker to share them.

For session-based MCP clients, route requests to the original worker using
`Mcp-Session-Id`. Sessions, event streams and in-flight cancellation targets
stay in process memory. The per-request protocol can operate without a session.

For example, workers on a single host can share a SQLite database.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';
import { createSqliteStore } from '@bdbrown4/agentgate/state/sqlite';
import { DatabaseSync } from 'node:sqlite';

const site = { name: 'Kitchen', url: 'https://kitchen.example' };
const state = createSqliteStore(new DatabaseSync('agentgate.db'));
createAgentGateway({
  site,
  state,
  auth: { oauth: { issuer: site.url, store: state } },
  rateLimit: { max: 120, store: state },
});
```

The SQLite adapter sets the connection's busy timeout to 5,000 ms by
default. For another value, pass `{ busyTimeoutMs: 10000 }` as the second
argument to `createSqliteStore`. Size this wait alongside request deadlines.

PostgreSQL and Redis adapters take a `pg` pool or a `redis` client. Attach
an `error` listener before connecting, and keep connection details out of
logs. The [shared state guide](multi-instance.md) covers recovery, adapter
requirements and tests with real services.

## Multiple instances

For built-in OAuth, configure the same issuer, resource audience, consent
policy and store namespace on every replica. Clients can then register,
authorize, exchange codes and refresh tokens across workers. The store must
support TTLs, atomic `incr` and atomic `take`. Moving from private memory
requires dynamic clients to register again and users to authorize again.
See [Sharing built-in OAuth state](oauth-state.md) for rollout steps and
record lifetimes.

Additional features can share the same store.

- Set `rateLimit.store` to enforce one quota per identity and window across workers.
- Set the same `csrfSecret` on all workers so each can verify a form signature
  and decide an approval created by another worker.
- Configure `a2a.store` with `createStateTaskStore(state)` so workers can read
  and cancel tasks across instances.
- Use a store with `compareAndSet` for single-use decisions under concurrency.

## Health checks

`GET /health` returns 200 with `{ ok: true, name }`. Point your load balancer
at it; it does not touch the state store.

## Restart and recovery

Unexpired records in a persistent store survive a gateway restart.

- SQLite: a file on disk - back it up like any database.
- Postgres/Redis: your existing backup and failover stories apply.
- In-memory: everything is gone - pending approvals expire, sessions drop,
  rate counters reset (agents simply reconnect).

Plan for MCP clients to establish a fresh session after a restart. For A2A,
check that the task survives on another worker before relying on `tasks/get`.

### Recover an interrupted purchase

An application that adopts [transaction claims](transactions.md) must
coordinate **every writer** for an effect. Use the same merchant, purchase
ID and effect across routes. Recheck identity, authorization and approved
terms on each attempt. Use one durable store with atomic insertion and
compare-and-set, or build the claim inside your own database transaction.

Treat `running` and `unknown` as unresolved. Look up the original provider
operation using the stored route and stable key. Keep the claim if the
answer is inconclusive. A timeout, cold start or missing notification
cannot justify a fresh payment. Preserve the claim through rollback.

## Reverse proxies

- Keep `rateLimit.trustProxy: false` unless a proxy you control sets
  `X-Forwarded-For`; otherwise clients forge their own buckets.
- Terminate TLS in front; the gateway speaks plain HTTP.
- `basePath` lets you serve the whole surface under e.g. `/agent` without
  rewriting routes upstream.

## Deploying a new version

When adopting [TypeScript 4.3 or Connect 1.3](migration.md#typescript-43-and-connect-13),
drain or migrate existing attempts before switching traffic. Older workers
that skip the shared claim can still perform the operation. Installing the
new package alone leaves existing payment handlers unchanged.

**When upgrading from TypeScript 3.12.x to 4.x, stop all old writers sharing a journal
or payment store before starting any new worker.** Include queues, webhooks
and reconciliation jobs. Drain approvals too. Follow the
[journal cutover and rollback procedure](migration.md#upgrading-shared-journals). A rolling
update can dispatch the same operation twice across these versions.

For compatible versions, start the new worker, check `GET /health`, verify
required dependencies separately and drain the old worker. The health
route is a liveness check. It skips the rate store, so it can still reply
during a store outage. Configure [shared state](multi-instance.md) for
each feature that must survive a restart. Workers using the same persistent
`auth.oauth.store` and compatible record format can continue
to accept valid tokens. With private memory, dynamic clients must register
again and users must authorize again when their worker exits. MCP clients
reconnect and start fresh sessions regardless of the OAuth store.

## Serverless

On a Fetch platform, use a shared Postgres or Redis store and keep approvals
short-lived. Set `auth.oauth.store` explicitly for built-in OAuth so a cold
start preserves registrations and valid tokens. Plan for MCP clients to
reconnect after a cold start. See the Next.js adapter for an example.

## Logs

Use `onEvent` for audit events. For [MCP analytics](mcp-analytics.md#operate-across-workers),
sum callback increments once across workers. Adding each worker’s snapshots
to the same stream would count operations twice. Snapshots live in memory
and restart empty. Keep [HTTP counters](public-documents.md#anonymous-counts)
for requests rejected before MCP dispatch. Review [data boundaries](data-boundaries.md)
before exporting either series.
