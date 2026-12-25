# Sharing built-in OAuth state

To run the complete flow with a local client, use the
[native OAuth walkthrough](native-oauth.md). It includes separate Python,
.NET, Go and Rust servers with a protected MCP tool and a shared example of
the HTTP exchange.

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

By default each TypeScript OAuth server creates a private `MemoryStore`, even when the
gateway has a top-level `state` adapter. Its data
disappears on restart. Sharing a single `MemoryStore` between gateways works
for local tests. To share quota counters as well, set `rateLimit.store` separately.

## Upgrading from 3.3.0 or earlier

Plan a coordinated cutover. Stop serving the old OAuth endpoints and resource
servers together before routing requests to the new ones. A mixed deployment
can accept old credentials on one worker and reject them on another.

- **Require new consent.** The server ignores earlier codes, access tokens and
  refresh tokens. Existing unexpired client registrations still work. Let old
  records expire normally. Clearing a shared store would also delete unrelated
  application state.
- **Review saved ownership.** The new `principal.id` is an opaque
  `oauth:<digest>` derived from issuer, client and approving identity.
  It stays stable through rotation. Never transfer tasks, approvals or other
  records owned by an earlier `oauth:<clientId>` to the first user to reconnect.
  Require independent proof of ownership or start a new task and approval.
- **Update custom consent if you need refresh tokens.** Return a stable
  `subject` from `onAuthorize` and add `onRefresh` before deploying. Without
  both, custom approvals receive an access token only. The built-in API key
  flow checks the original key automatically.
- **Serialize refresh requests per grant.** A second use of a refresh token,
  including concurrent retries from another worker, revokes the whole grant.
  If a response is lost, start a new authorization flow.

## Choosing the approving identity

With the built-in API key flow, each distinct key has its own identity even
when two keys have the same display name. Rotating a key changes ownership.
If several people share a key, the gateway cannot tell them apart. Use a
consent hook with a stable account identifier for individual ownership.

The following example takes two functions from the application. The first
checks the signed-in account and the user's consent for this client. The
second checks that the account and consent are still active and all requested
scopes are still permitted. Configure the gateway's supported scopes as in
the example above.

```ts
import type { AuthorizeRequest, OAuthOptions } from '@bdbrown4/agentgate'

export function accountConsent(
  approve: (request: AuthorizeRequest) => Promise<{ id: string; scopes: string[] } | null>,
  stillAllowed: (id: string, client: string, scopes: string[]) => Promise<boolean>,
): OAuthOptions {
  return {
    async onAuthorize(request) {
      const account = await approve(request)
      if (!account) return false
      return { subject: account.id, scopes: account.scopes }
    },
    onRefresh({ subject, clientId, scopes }) {
      return stillAllowed(subject, clientId, scopes)
    },
  }
}
```

Use a stable, unique ID from the application's authenticated session. Include
the tenant when account IDs are tenant-local. Never trust a display name or
an ID from query parameters. Returning `true` or a scope array still works,
but creates a new identity for each authorization. These approvals always
issue an access token only. They require fresh consent when it expires, even
if the server advertises refresh support for subject-bearing grants.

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
| Dynamic client and prior authorization marker | Up to 24 hours | 1,000 protected slots per issuer |
| Opt-in client metadata cache | Up to 24 hours | 1,000 separate slots, refetched on a hash collision |
| Authorization code | 5 minutes | `auth.oauth.codeTtlMs` |
| Access token | 1 hour | `auth.oauth.accessTokenTtlMs` |
| Refresh token inactivity limit | 30 days | `auth.oauth.refreshTokenTtlMs` |
| Grant and links to issued refresh tokens | Same as refresh token inactivity limit | `auth.oauth.refreshFamilyTtlMs` |

The registration counter selects the next slot across replicas. A busy slot
returns HTTP 429 with `Retry-After`. The gateway never evicts a live client to
make room and never scans the store for a free slot. Registrations expire
automatically. Rate-limit public registration requests at the edge to keep
capacity available. Codes and refresh tokens require a current client and
registered redirect URI. Once a dynamic registration expires, register again
and obtain new consent even if the grant would otherwise last longer. Client
metadata lookup requires explicit opt-in and honors local host policy on a
cache hit.

Set `refreshTokenTtlMs` to zero to disable refresh. Access-only grants expire
with their access token. The first code exchange fixes the deadline for
renewable grants. A refresh can extend the
inactivity window only up to that deadline. Each exchange rechecks supported
scopes. A removed API key or withdrawn permission prevents renewal. Access
tokens remain usable up to their own expiry or the grant deadline unless the
grant is revoked earlier. Use short access lifetimes when permissions change
frequently.

The store uses SHA-256 digests of codes and tokens as lookup keys. The raw
values are never saved there. Restrict access to the store and its backups
because the records include client metadata, a key digest or account
identifier, granted scopes and audiences.
Calling `state.clear()` removes all OAuth records along with the other state
in that store. SQL adapters reject expired records immediately. Schedule
database maintenance to remove stale rows if needed.

An exchange consumes a code or a refresh token's one-use ticket atomically.
Only one worker can redeem it. The server keeps a link from each issued
refresh token to its grant until the absolute deadline. Reuse removes the
grant, so all associated access and refresh tokens stop working, including a
pair a concurrent worker may just have returned. Only fresh consent can create
a grant. Issuing tokens uses separate writes. If the exchange fails after
consumption, start a new authorization flow. The gateway never falls back to
a process-local OAuth store during a backend outage.
