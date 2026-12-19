# Permissions

Who may call which tool, and what an agent sees when they may not.

## The model in one paragraph

Every request resolves to a `Principal` (`id`, `name`, `scopes`,
`anonymous`, optional `tenant`). Starting in 3.0, every tool must declare
`public: true` or at least one scope by default. `gateway.decideToolCall(principal, tool)`
checks the caller's scopes, and `gateway.visibleTools(principal)` determines
which tools appear in discovery. Custom handlers can use the same decision
before invoking an operation.

The private [governance report](release-review.md) compares registered scopes
and approval rules across releases, including tools an anonymous caller cannot see.

## Principals

| Caller | `id` | scopes |
| --- | --- | --- |
| No credential, anonymous access permitted, with or without configured keys | `anon:sess:<hash>` (per transport session) or `anon:req:<uuid>` | `[]` |
| Valid API key | `key:<sha256-8>` | the key's `scopes`, or `['*']` when unset |
| Built-in OAuth | `oauth:<opaque digest>` bound to issuer, client and approving identity | granted scopes |
| Introspection with a user subject | `introspect-user:<sub>` | verified scopes |
| Client-only introspection | `introspect-client:<client_id>` | verified scopes |
| Your `verify` / authenticators | whatever you return | whatever you return |

`name` is for humans in audit logs. Use `id` for ownership checks. Anonymous callers
receive no scopes. An intentionally public tool can still be called anonymously,
as can an unscoped tool when explicit policy is disabled. A scoped tool requires
an identity source at startup. On upgrade, follow the
[ownership and consent checklist](migration.md) before restoring user access.

## MCP requests from browsers and proxies

The [Streamable HTTP specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
requires validation of a supplied Origin. The gateway checks the mounted MCP
endpoint before routing any method, including OPTIONS. A rejected request
returns HTTP 403 without dispatching a tool. Native clients can omit Origin.

- Set `site.url` to your public HTTP or HTTPS URL. Its host and any nondefault
  port identify the server. A Fetch request can omit Host. When supplied, Host
  must match the request URL. Add other exact destination authorities through
  `mcp.allowedHosts`.
- Local development works on `localhost`, `127.0.0.1` and `[::1]` with changing
  ports. A local browser must match the listener's scheme, host and port unless
  you explicitly authorize its origin.
- Put additional browser origins in `cors.origins` as exact serialized origins
  with no trailing slash. Adding a host alias alone grants no additional browser
  origins. A wildcard CORS setting does not admit arbitrary MCP origins.
- Legacy private-network preflight approval is off by default. Enable
  `cors.allowPrivateNetwork` only when needed. It requires an OPTIONS request
  with `Access-Control-Request-Method`, `Access-Control-Request-Private-Network: true`
  and an explicitly listed exact origin.
  An origins list containing only `*` never grants it.
- The Node and Express adapters use the direct connection by default. Enable
  `trustProxy` only behind a trusted proxy that sets the forwarded host and
  scheme. For a Fetch integration, supply a request URL matching the effective
  destination.

For example, a site can serve a second hostname and allow a specific browser
application to connect.

```ts
const gateway = createAgentGateway({
  site: { name: 'Example shop', url: 'https://shop.example' },
  mcp: { allowedHosts: ['api.shop.example'] },
  cors: { origins: ['https://assistant.example'] },
  access: { requireExplicitPolicy: true },
});
```

Continue to enforce authentication and tool permissions independently. These
transport checks do not authenticate a user.

## Tool policy

- Use `scopes: ['orders:read']` to require every listed scope or `'*'`.
  Scopes take precedence if a tool also sets `public: true`.
- Use `public: true` if the tool needs no scopes. Anonymous callers can use
  it when the protocol endpoint accepts anonymous requests.
- Leaving both out raises `ConfigurationError` by default. Neither an empty
  scope list nor `public: false` supplies a policy. Scope names must be
  nonblank strings.

`auth.required: true` only closes the protocol endpoints (`/mcp`, `/a2a`) to
callers with no credential at all. Per-tool scopes are the fine-grained control
and apply even when `auth.required` is false.

The gateway checks access before validating tool arguments. A tool hidden
from a caller returns the same JSON-RPC error as an unknown tool. The
application can still log a denied call using its audit hook.

## Resources and prompts

Declare `scopes` directly on a resource or prompt to filter the caller's
tool card, lists and reads. For example, a resource with
`scopes: ['library:read']` requires that scope or a wildcard. The scopes
are independent of any tool with a similar name. Omit the field for
public content. An empty scope array is a configuration error.

These checks decide who can use an entry. Only expose a resource this way
when every authorized caller should see the same data. For account-specific
records use a scoped tool that checks the record against the principal.

## Reusable policy presets (`ToolPolicy`)

For hosts that need more than static scopes, the package exports `ToolPolicy`
and `policyPresets` - an ordered rule layer you can consult before calling a
tool (it does not change the gateway's own decision; combine the two):

```ts
import { ToolPolicy, policyPresets } from '@bdbrown4/agentgate';

const policy = new ToolPolicy([
  policyPresets.readOnly('search_products'),
  policyPresets.bounded(3, 'create_quote'),   // three calls, then ask
  policyPresets.timeLimited(60_000, 'refund'), // allowed for one minute
  policyPresets.denied('delete_account'),
], { isReadOnly: (tool) => tool.startsWith('search_') || tool === 'list_orders' });

const grant = policy.authorize('create_quote', principal); // allow | ask | deny, consuming
if (grant.effect === 'allow') {
  // run the tool - the use is already recorded, atomically with the decision
}
```

`authorize()` is the single pre-effect gate: it decides and, when the effective
rule allows, records the use in one synchronous step, so a caller never acts on
a permission it has not paid for. Enforce the returned decision immediately
before the effect: act only when `grant.effect === 'allow'`, and never act on a
`decide()` preview. `decide()` is the non-consuming preview (safe
to call repeatedly, e.g. to render a prompt or to branch on `ask` before asking
a human) - it grants nothing. When the answer is `ask`, the human's approval is
the grant; afterwards call `consume(tool, principal, rule)` with the rule the
decision named, which records the use against that one rule and refuses when it
was exhausted meanwhile.

`readOnly` rules only match tools the policy can positively classify as reads:
pass `isReadOnly` when constructing the policy. No classifier - or a tool it
does not recognize - means the rule matches nothing, because an `allow` that
silently covers a write is not read-only.

Guarantees: within one process a `ToolPolicy` instance is safe across
simultaneous calls - check and increment happen with no `await` between them,
so two concurrent calls can never both take the last use. `ToolPolicy` state is
in memory, per process: limits are enforced per process, not across workers or
replicas. A fleet that must share a budget should funnel the effect through one
enforcing process (or wrap the rules in a shared store of your own).

Precedence, enforced in that order: a paused policy denies everything; an
explicit deny beats every allow; otherwise the most specific rule wins (an exact
tool name beats `'*'`, and among equally specific rules the earlier one wins);
with no matching rule the default effect is `ask` (configurable). Rules stop
matching when they expire (`expiresAt`, absolute milliseconds) or run out of
uses (`maxUses` shared, `perPrincipal` per caller). `pause()`, `resume()`,
`revoke(tool?)` and `addRule()` take effect immediately. `revoke(tool)` drops
only that tool's exact rules and leaves wildcard rules alone; `revoke('*')`
clears the wildcard rules; `revoke()` clears everything. Presets: `readOnly`,
`askEveryTime`, `allowOnce`, `timeLimited(ms)`, `bounded(n)`, `denied`.

## Hiding vs refusing

`tools/list` returns the tools visible to this caller. An empty list is a
valid result. If the caller sends `tools/call` for a hidden tool, the gateway
returns JSON-RPC error `-32602` with `Unknown tool: <name>`, just as it would
for an unregistered name. The response echoes the requested name without
disclosing the required scopes or the input schema.

## Startup validation

The gateway checks configured tools at startup and checks new tools during
plugin or registry registration. Scoped tools and `auth.required: true`
always require at least one identity source in `auth.keys`, `auth.oauth`,
`auth.verify` or `auth.authenticators`.

Approval and scope policy are also snapshotted when a tool is registered. A
registered tool object is live, so anything holding it could flip
`requiresApproval` or widen `scopes` after validation; dispatch compares the
object against the snapshot and refuses a changed policy
(`ToolPolicyChangedError`) instead of running the handler under it. To change a
tool's policy, `gateway.registry.tools.unregister(name)` and register the
corrected tool - registration re-runs validation - rather than mutating the
registered object.

```ts
createAgentGateway({
  site,
  access: { requireExplicitPolicy: true },
  auth: { keys: [{ key: process.env.AGENT_KEY!, scopes: ['orders:read'] }] },
  mcp: { tools: [
    { ...searchProducts, public: true },
    { ...listOrders, scopes: ['orders:read'] },
  ] },
});
```

### Migrating from 2.x

1. Declare an access policy on each tool, including [OpenAPI imports](openapi.md)
   and tools added by plugins.
2. To list outstanding declarations in a local migration environment, temporarily
   set `access: { requireExplicitPolicy: false }` and run `npx agentgate check`.
   In this compatibility mode, unscoped tools are callable by anyone who can
   use the protocol endpoint. The check warns about them by name. It exits
   successfully for warnings alone.
3. Remove the compatibility setting and run the check again. A missing policy
   now prevents startup. Exercise plugins that register tools after startup
   in your integration tests as well.

## Multi-tenant

Set `tenant` on the principal in your verifier. Approvals, A2A tasks and rate
limit keys can then be scoped per tenant. See [Human approvals](approver-integration.md)
for how to bind decisions to the correct tenant.

## Testing your policy

The [access matrix tests](../test/access-matrix.test.ts) exercise caller
permissions. The [policy configuration tests](../test/config-policy.test.ts)
cover registration. Try the [sample quote shop](../test/fixtures/quote-shop.ts)
to experiment with a small catalog.
