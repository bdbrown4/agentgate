# Deployment and recovery

What to run in production, where state lives, and how to survive restarts.

## Checklist

- [ ] Real `site.url` and `site.name` (`npx agentgate check` is clean)
- [ ] `auth.required: true` with keys or OAuth, or an explicit decision to stay open
- [ ] Scopes or `public: true` on every tool, plus `access.requireExplicitPolicy: true`
- [ ] A shared `StateStore` when you run more than one instance
- [ ] `rateLimit.store` set to that store when the limit must be global
- [ ] `cors.origins` limited to the sites that actually need browser access
- [ ] `onEvent` wired to your log/metrics sink
- [ ] Approvals with `authenticateApprover`, `separateRequester` and `csrfSecret`

## Stateless vs stateful

The gateway itself is stateless: every request is Fetch in / Fetch out, so you
can run it on any Node host, behind any proxy, or in a serverless function.
Everything that needs to survive a request lives in the `StateStore`:

| State | Key | Used by |
| --- | --- | --- |
| Rate counters | `rate:<key>:<windowStart>` | Shared rate limits |
| Approvals | `approval:<id>`, `approval-match:...` | Approval gates |
| A2A tasks | `a2a:task:<id>` | `tasks/get`, `tasks/cancel` |
| Payment journal | journal keys | Payment idempotency and recovery |
| Operation records | `operations:...` | One economic operation per key |

Not everything is store-backed. These live in process memory and do not
cross instances or restarts:

- OAuth state: registered clients, authorization codes, access and refresh
  tokens, and the client-metadata (CIMD) cache;
- MCP sessions (the `mcp-session-id` map) and their event streams;
- in-flight requests (cancellation targets).

So OAuth tokens issued by one instance are unknown to another, and an MCP
session belongs to the instance that created it. Run a single instance when
you rely on those, or route a session to its instance (sticky sessions).

Default is `MemoryStore` - perfect for development and single-process demos,
lost on restart. For anything else, use a shared store:

```ts
import { createSqliteStore } from '@bdbrown4/agentgate/state/sqlite';
import { DatabaseSync } from 'node:sqlite';

const state = createSqliteStore(new DatabaseSync('agentgate.db'));
createAgentGateway({ site, state, rateLimit: { max: 120, store: state } });
```

Postgres and Redis adapters take your `pg` `Pool` / `redis` client the same
way. Details per adapter and the real-service test procedure live in
[multi-instance.md](multi-instance.md).

## Multiple instances

With one shared store:

- the rate quota is one atomic counter per identity and window - two
  instances enforce the same limit;
- approvals created on one instance can be decided on another (set
  `csrfSecret` so both verify the same form signature);
- A2A tasks are readable and cancellable from any instance;
- `compareAndSet` makes single-use decisions (approve once, take a task
  once) safe under concurrency.

Without a shared store each process keeps its own map - limits are per
instance and state does not cross a restart.

## Health checks

`GET /health` returns 200 with `{ ok: true, name }`. Point your load balancer
at it; it does not touch the state store.

## Restart and recovery

State lives in your store, so a restart loses nothing if the store persists:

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

## Zero-downtime deploys

Two instances behind the load balancer, shared store, rolling restart: old
instance drains, new one is ready at `/health`. Approvals, A2A tasks, rate
counters and payment records cross instances through the store. MCP sessions
and OAuth tokens do not: a client pinned to a draining instance reconnects
(Streamable HTTP) and gets a fresh session, and OAuth clients re-authorize.
Sticky sessions by `mcp-session-id` avoid the reconnect churn.

## Serverless

Works when the platform speaks Fetch (`Request`/`Response`) and you accept
cold starts: use a shared store (Postgres/Redis), no in-memory assumptions,
and keep approvals short-lived. MCP sessions and OAuth state are per process,
so a cold start ends them - clients reconnect and re-authorize. The Next.js
adapter is the reference shape.

## Logs

`onEvent` gives you one structured object per request/tool call/A2A message/
approval decision. Keys and arguments never appear - only ids, names, paths,
status codes and durations. Ship events to your log sink; the gateway has no
log files of its own.
