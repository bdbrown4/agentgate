# Sharing built-in OAuth state

Pass a shared `StateStore` in `auth.oauth.store`. With the built-in
OAuth server enabled, a client can register on one worker, authorize on another
and exchange or refresh a token on any worker.

```ts
import { createAgentGateway, type StateStore } from '@bdbrown4/agentgate'

export function shopGateway(state: StateStore, key: string) {
  return createAgentGateway({
    site: { name: 'Shop', url: 'https://shop.example' },
    state,
    auth: {
      required: true,
      keys: [{ key, scopes: ['catalog:read'] }],
      oauth: { issuer: 'https://shop.example', store: state },
    },
  })
}
```

Each replica needs the same Redis prefix, PostgreSQL table or SQLite database
file and table. Use the same issuer, resource audience, consent policy and
clock settings across replicas. Each issuer gets its own namespace derived
from the issuer URL. Use a different issuer or separate store for independent
environments. See [multi-instance deployment](multi-instance.md) for adapters
and the routing requirements of process-local MCP sessions and streams.

By default each OAuth server creates a private `MemoryStore`, even when the
gateway has a top-level `state` adapter. Its data
disappears on restart. Sharing a single `MemoryStore` between gateways works
for local tests. To share quota counters as well, set `rateLimit.store` separately.

## Upgrade from 2.4.0

If you keep the default private OAuth store, the synchronous API still works.
To enable shared storage, follow these steps.

1. Update any direct callers of `oauth.verify(token)` to
   `await gateway.oauth?.verifyAsync(token)`. The synchronous method remains
   available for `MemoryStore`. Gateway routes already use the async method.
2. Configure the store before enabling traffic. A custom store must support
   TTLs, atomic `incr` and atomic get-and-delete via `take`. OAuth checks
   `takeIsAtomic === true` at startup. The Redis adapter prefers `getDel`
   or `getdel`, which require Redis server 6.2 or newer. On older servers,
   provide a client wrapper exposing `eval` and omitting both GETDEL methods
   so the adapter uses its atomic Lua script.
3. Coordinate the switch across all OAuth endpoints. Earlier versions stored
   credentials in private process memory even with an adapter configured.
   They cannot transfer that state. Existing dynamic clients need to register
   again and users need to authorize again. Treat client IDs as opaque strings.

## What is stored

| Record | Default lifetime | Configuration |
| --- | --- | --- |
| Dynamic client and prior authorization marker | Up to 24 hours | 1,000 rotating slots per issuer |
| Opt-in client metadata cache | Up to 24 hours | 1,000 separate slots, refetched on a hash collision |
| Authorization code | 5 minutes | `auth.oauth.codeTtlMs` |
| Access token | 1 hour | `auth.oauth.accessTokenTtlMs` |
| Refresh token | 30 days | `auth.oauth.refreshTokenTtlMs` |

The registration counter persists across restarts. Replacing a registration
slot invalidates its previous client ID. The prior authorization marker is
bound to the registration and expires with it. Client metadata lookup still
requires explicit opt-in and honors the local host policy on a cache hit.

The store uses SHA-256 digests of codes and tokens as lookup keys. The raw
values are never saved there. Restrict access to the store and its backups
because the records include client metadata, granted scopes and audiences.
Calling `state.clear()` removes all OAuth records along with the other state
in that store. SQL adapters reject expired records immediately. Schedule
database maintenance to remove stale rows if needed.

An exchange consumes the code or refresh token atomically before validating
the exchange parameters. Only one worker can redeem it. Issuing the new pair
uses separate writes. If the exchange fails after consumption, start a new
authorization flow. The gateway never falls back to a process-local OAuth
store during a backend outage.
