# Deployment and recovery

What to run in production, where state lives, and how to survive restarts.

## Checklist

- [ ] Real `site.url` and `site.name` (`npx agentgate check` is clean)
- [ ] Decide whether the protocol endpoints require credentials. Configure keys, OAuth, a verifier or authenticators for `auth.required: true` and for any scoped tools.
- [ ] Declare scopes or `public: true` on every tool, including imports and plugins. Keep the 3.0 default of `access.requireExplicitPolicy: true` and resolve [migration warnings](permissions.md#migrating-from-2x).
- [ ] A shared `StateStore` when you run more than one instance
- [ ] `auth.oauth.store` set explicitly when built-in OAuth must work across workers or restarts
- [ ] `rateLimit.store` set to that store when the limit must be global
- [ ] `cors.origins` limited to the sites that actually need browser access
- [ ] `onEvent` wired to your log/metrics sink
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
| Operation records | `operations:...` | One economic operation per key |

Built-in OAuth defaults to its own private `MemoryStore`, even when you set
top-level `state`. With this default, route every step of the OAuth flow and
requests using the issued tokens to the same worker. A restart loses those
records. Set `auth.oauth.store` on each worker to share them.

MCP sessions, event streams and in-flight cancellation targets stay in
process memory. Route each session to its original worker using
`Mcp-Session-Id`.

For example, workers on a single host can share a SQLite database.

```ts
import { createSqliteStore } from '@bdbrown4/agentgate/state/sqlite';
import { DatabaseSync } from 'node:sqlite';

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

MCP clients reconnect automatically (Streamable HTTP with `mcp-session-id`);
A2A clients poll `tasks/get` by id.

## Reverse proxies

- Keep `rateLimit.trustProxy: false` unless a proxy you control sets
  `X-Forwarded-For`; otherwise clients forge their own buckets.
- Terminate TLS in front; the gateway speaks plain HTTP.
- `basePath` lets you serve the whole surface under e.g. `/agent` without
  rewriting routes upstream.

## Deploying a new version

**For a 3.12.x upgrade, stop all 3.12.2 and earlier writers sharing a journal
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

`onEvent` gives you one structured object per request/tool call/A2A message/
approval decision. Keys and arguments never appear - only ids, names, paths,
status codes and durations. Ship events to your log sink; the gateway has no
log files of its own.
