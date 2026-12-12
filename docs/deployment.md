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
| MCP sessions | session ids | Streamable HTTP sessions |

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
instance drains, new one is ready at `/health`. Sessions keyed by
`mcp-session-id` may land on the other instance - that is why the store is
shared.

## Serverless

Works when the platform speaks Fetch (`Request`/`Response`) and you accept
cold starts: use a shared store (Postgres/Redis), no in-memory assumptions,
and keep approvals short-lived. The Next.js adapter is the reference shape.

## Logs

`onEvent` gives you one structured object per request/tool call/A2A message/
approval decision. Keys and arguments never appear - only ids, names, paths,
status codes and durations. Ship events to your log sink; the gateway has no
log files of its own.
