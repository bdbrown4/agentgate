# Running AgentGate as more than one instance

Single instance is the default and needs no configuration: every store is
in-process. This document covers what is shared when you run several instances
behind a load balancer, what stays local, and how to migrate.

## Topology

```
                    ┌────────────────────────┐
   clients ────────▶│  load balancer         │
   (MCP / A2A /     │  sticky for sessions,  │
    WebMCP / OAuth) │  streams and OAuth     │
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

The shared `StateStore` is the only coordination point. Anything not listed
below is per-instance by design.

## State inventory

| State | Owner | Lifetime | Operations | Outage behavior |
|---|---|---|---|---|
| Approval records `approval:<id>` | `ApprovalGate` | TTL (default 300 s) or until decided | get, set, take, compareAndSet | Protected calls fail closed (no write, error result) |
| Approval match index `approval-match:<principal>:<tool>:<hash>` | `ApprovalGate` | Same TTL as the decision | get, set, delete | Same: fail closed |
| Rate-limit counters `rate:<key>:<windowStart>` | `RateLimiter` via `rateLimit.store` | One window | incr (atomic) | Degrades to a per-instance cap, never to no limit |
| A2A tasks `a2a:task:<id>` | `createStateTaskStore` (opt-in) | Until terminal, or TTL | get, set | Requests fail; in-memory store remains the default |
| Operations journal `operations:op:<id>` (locks `operations:lock:<id>`) | `OperationsJournal` | Operation TTL, or until terminal | get, set, incr, compareAndSet (optional) | Requests fail; no write |
| MPP payment outcomes `mpp:outcome:<id>`, payloads `mpp:payload:<id>`, used challenges `mpp:used:<id>` | `MppPayments` | Payment TTL | get, set, incr | Payment requests fail; no write |
| Payment budget `payments:budget:*` | `PaymentBudget` | Rolling window | get, set, add | Payment requests fail; no write |
| MCP sessions, SSE streams, in-flight cancellations | `mcp` surface | Connection | process-local Maps | Instance-local: requires sticky routing |
| OAuth clients, codes, access and refresh tokens | `OAuthServer` | Token TTL | process-local Maps | Instance-local: requires sticky routing |

Deployment limits:

- **SQLite** is a shared store only for several processes on one host
  (the database serializes writers). Do not put it on a network share.
- **MCP sessions, SSE streams and OAuth grants** live in one process. Route a
  client to the same instance (sticky sessions keyed by `Mcp-Session-Id` and
  OAuth cookies), or accept that a reconnect starts a new session.
- **Streams** are bound to the connection that opened them. The protocol has
  no cross-instance stream handoff, so a reconnect may land elsewhere and
  resumes from scratch; that is why routing must be sticky for streaming
  clients.
- `take` on Redis is atomic only with a client that exposes `getdel` (Redis
  6.2+); `compareAndSet` on Redis needs a client that exposes `eval` (Lua).
  Without them the approval decision falls back to a documented non-atomic
  read-then-write.

## Enabling shared state

```ts
const store = createRedisStore(redisClient); // or Postgres, or SQLite

const gateway = createAgentGateway({
  site,
  state: store,                                  // approvals and other gateway state
  rateLimit: { max: 100, windowMs: 60_000, store }, // one quota across instances
  a2a: { onMessage, store: createStateTaskStore(store) },
});
```

## Migration and rollback

1. **Prepare the service** (Redis or PostgreSQL) and confirm connectivity from
   every instance. The adapters create their table/keyspace lazily.
2. **Deploy with the shared store but keep a single instance first.** Pending
   approvals live in memory today: drain or accept expiring them (TTL 300 s).
3. **Scale out.** Route sessions and OAuth with sticky sessions.
4. **Rollback** is configuration-only: remove `rateLimit.store`, `state` and the
   task store and restart. Counters and approvals in the shared store are
   ignored afterwards; approval records expire on their own TTL. Nothing in the
   service needs to be dropped, and no data is migrated into the instance.

## Validation procedure (real services)

The in-repo suite proves the contract on memory and SQLite. Against disposable
Redis/PostgreSQL services, run:

```
npm run test:services   # with:
AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379
AGENTGATE_TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/agentgate_test
```

`test/multi-instance-services.test.ts` checks, on both services: atomic
`incr` (20 concurrent increments → exactly 1..20), exactly one `compareAndSet`
winner, and single-use `take`. `test/multi-instance.test.ts` checks the
gateway-level behavior on memory and SQLite: 20 concurrent requests with limit
10 → exactly 10 admitted, a second tenant gets its own quota, window reset, a
quota-store outage keeps a per-instance cap, approvals decided and consumed
across instances, revocation across restart, fail-closed and recovery when the
authorization store is down, and A2A task ownership across restart.
