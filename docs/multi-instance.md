# Running AgentGate as more than one instance

By default, state stays in a single process. This guide covers load balancing,
shared state and migration. For the native store constructors and a runnable
SQLite recovery exercise in four languages, see [Native state and recovery](native-operations.md).

## Topology

```
                    ┌────────────────────────┐
   clients ────────▶│  load balancer         │
   (MCP / A2A /     │  sticky for MCP        │
    WebMCP / OAuth) │  sessions and streams  │
                    └───────┬──────┬─────────┘
                            │      │
                     ┌──────▼─┐ ┌──▼──────┐
                     │gateway │ │gateway  │     N interchangeable instances
                     │  1     │ │  2      │
                     └───┬────┘ └───┬─────┘
                         │          │
                 ┌───────▼──────────▼────────┐
                 │ shared StateStore         │
                 │ Redis | PostgreSQL |      │
                 │ SQLite (one host only)    │
                 └───────────────────────────┘
```

Configure the shared store for each feature you use. An application with
its own transactional database can also persist [purchase claims](transactions.md#storage-and-rollout)
alongside its business records.

## State inventory

| State | Owner | Lifetime | Operations | Outage behavior |
|---|---|---|---|---|
| Approval records `approval:<id>` | `ApprovalGate` | Until consumed or expired, default 300 seconds | get, set, delete, atomic take and compareAndSet | Refuse protected work if the decision cannot be confirmed |
| Match and deadline indexes `approval-match:…` and `approval-pending:<principal>` | `ApprovalGate` | Each pending ID has its own deadline | get, set, delete, atomic add and compareAndSet, list for upgrading old counters | Refuse a new request if no slot can be confirmed |
| Rate counters `rate:<key>:<windowStart>` | `RateLimiter` via `rateLimit.store` | One fixed window plus a cleanup margin | atomic incr, optionally get, add and compareAndSet for batches | Fall back to one cap per instance |
| A2A tasks `a2a:task:<id>` | `createStateTaskStore` (opt-in) | No expiry by default, including terminal tasks. Set `ttlSeconds` to expire after the last write | get, set, atomic add and compareAndSet | Fail requests that need the unavailable store |
| Journal `operations:op:<id>` | `OperationJournal` | Until removed by host policy | get, atomic add and compareAndSet for shared work | Read back uncertain writes before retrying |
| Purchase claims `transactions:v1:<key>` | `TransactionJournal` | No automatic expiry | get, atomic add and compareAndSet | Preserve unresolved claims and look up the original operation |
| [MCP counts](mcp-analytics.md#operate-across-workers) | Per-process snapshot and optional callback | 1–24 UTC hours in memory | Sum callback increments once across workers | Restarts clear snapshots. The callback has no delivery retry. |
| MPP `mpp:used:…`, `mpp:payload:…`, `mpp:accepted:…`, `mpp:outcome:…`, `mpp:claim:…` and `mpp:retry:…` | `Mpp` | Challenge lifetime plus recovery time, with a renewable delivery lease | get, set, atomic add and compareAndSet | Treat a possible acceptance or delivery as uncertain and retain provider evidence |
| Payment budget `payments:budget:*` | `SpendBudget` | Holds have deadlines. Settled spend counts through its fixed window | get, list, atomic add and compareAndSet, optional getMany | Reconcile with the journal before releasing an uncertain hold |
| MCP sessions, SSE streams, in-flight cancellations | `mcp` surface | Session, connection or active request | process-local maps | Route to the owning worker |
| OAuth clients, codes, grants and tokens | `OAuthServer` via `auth.oauth.store` | Lifetime depends on the record | get, set, delete, atomic incr and take, optional add | Private memory by default. A shared store outage can interrupt sign-in and verification |

### Retention and availability

Setting `state` alone does not share A2A tasks. The default TypeScript
store keeps at most 1,000 tasks in process memory. With a shared store,
choose a retention period that covers task execution, polling and support.
For example, `createStateTaskStore(store, { ttlSeconds: 86400 })` retains
each task for one day after its last write. Completed and cancelled tasks
remain readable by authorized owners during that period. Without a TTL,
arrange cleanup yourself. Keep journal and payment evidence independently.

An expired SQL value is logically missing even if a row still exists. The
TypeScript SQLite and PostgreSQL adapters also remove up to 128 expired
rows after every 64 counted writes. These sweeps require traffic. Schedule
separate maintenance if the database must reclaim space while idle.

`GET /health` checks process liveness without consulting shared quota
state. Test database readiness separately. All five SDKs give a shared
quota operation a 500 ms budget. If it fails or times out, that worker
uses its local cap. A busy store can trigger this fallback while it is
still online. Each worker can then admit its own allowance. Enforce a
separate limit at ingress if a cluster must stay under a hard ceiling.

To check whether workers share a window, compare `X-RateLimit-Reset`
on requests for the same identity. With a 60-second window, shared
resets land on whole minutes in UTC. A reset at `12:01:17` suggests
a local window. Check store errors and latency before changing the
limit. Matching reset times alone cannot prove that workers share a
counter. The [rate settings](config-reference.md#ratelimit) explain
batch costs and the separate verification limit.

### Adapter requirements

- **SQLite** is a shared store only for several processes on one host
  (the database serializes writers). Keep it off network shares. The
  TypeScript adapter sets `PRAGMA busy_timeout` on the supplied connection,
  including during setup. `busyTimeoutMs` defaults to 5000. Use short
  transactions. A busy timeout longer than the quota budget does not
  extend that budget. Exercise concurrent reads and writes on the
  target filesystem. The [quota test](../connect/rate-conformance.py)
  uses write-ahead logging (WAL) on its disposable local database to
  reduce contention. Applications choose their own journal mode.
- **Redis and PostgreSQL** clients can emit asynchronous `error` events.
  Install a listener on your client or pool before connecting. For example,
  `pool.on('error', () => logger.warn('Database connection interrupted'))`
  avoids recording connection details. For event emitters without a listener
  the TypeScript adapters install a generic warning handler. Application
  code still handles rejected queries and reconnects.
- **MCP sessions** live in one process. Use `Mcp-Session-Id` for sticky routing.
- **OAuth** can use a [shared store](oauth-state.md) across instances. Set
  `auth.oauth.store` explicitly. With private memory, route all steps of a
  client's OAuth flow to the issuing process. A restart loses those records.
- **Streams** are bound to the connection that opened them. The protocol has
  no cross-instance stream handoff, so a reconnect may land elsewhere and
  resumes from scratch; that is why routing must be sticky for streaming
  clients.
- Atomic `take` uses `getDel` or `getdel` (Redis 6.2+). If the client exposes
  neither, the adapter can use `eval`. OAuth requires atomic consumption.
  `compareAndSet` needs a client that exposes `eval` (Lua). Approvals require
  atomic `take`, `add` and `compareAndSet`. MPP checks for `add` and
  `compareAndSet` at startup. A shared counter cannot replace either one.

## Enabling shared state

```ts
import {
  createAgentGateway, createStateTaskStore, type A2AHandlers, type SiteInfo,
} from '@bdbrown4/agentgate';
import { createRedisStore, type RedisLike } from '@bdbrown4/agentgate/state/redis';

export function sharedGateway(
  site: SiteInfo,
  redisClient: RedisLike,
  onMessage: NonNullable<A2AHandlers['onMessage']>,
) {
  const store = createRedisStore(redisClient);
  return createAgentGateway({
    site, state: store,
    rateLimit: { max: 100, windowMs: 60_000, store },
    a2a: { onMessage, store: createStateTaskStore(store, { ttlSeconds: 86400 }) },
  });
}
```

## Migration and rollback

These steps cover moving compatible workers from memory to shared storage.
For an upgrade from TypeScript 3.12.x to 4.x, [stop every old journal and payment writer](migration.md#upgrading-shared-journals)
and [upgrade shared approvals together](migration.md#upgrading-shared-approval-workers).

**Preserve purchase claims through rollback.** For any route using
[transaction recovery](transactions.md), first drain or migrate older
attempts. Keep the durable claim namespace available to every participating
worker. Never point a retry at an empty store or an older worker that
bypasses the claim. The reset procedure below applies only to disposable
state after business operations have been reconciled.

1. **Prepare the service** (Redis or PostgreSQL) and confirm connectivity from
   every instance. The adapters create their table/keyspace lazily.
2. **Deploy with the shared store but keep a single instance first.** Pending
   approvals live in memory today: drain or accept expiring them (TTL 300 s).
3. **Scale out.** Route MCP sessions to their original worker. For OAuth,
   coordinate the [one-time move to a shared store](oauth-state.md).
4. **Rollback.** Remove the shared store options and restart. The new
   process has no prior grants, counters, approvals or tasks. Clients using
   built-in OAuth must register and authorize again. The old store retains
   its records until expiration or cleanup.

## Validation procedure (real services)

The in-repo suite proves the contract on memory and SQLite. Against disposable
Redis/PostgreSQL services, run:

```
export AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379
export AGENTGATE_TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/agentgate_test
npm run test:services
```

`sdks/typescript/test/multi-instance-services.test.ts` checks, on both services: atomic
`incr` (20 concurrent increments → exactly 1..20), exactly one `compareAndSet`
winner, and single-use `take`. `sdks/typescript/test/multi-instance.test.ts` checks the
gateway-level behavior on memory and SQLite: 20 concurrent requests with limit
10 → exactly 10 admitted, a second tenant gets its own quota, window reset, a
quota-store outage keeps a per-instance cap, approvals decided and consumed
across instances, revocation across restart, fail-closed and recovery when the
authorization store is down, and A2A task ownership across restart.
