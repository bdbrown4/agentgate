# Permissions

Who may call which tool, and what an agent sees when they may not.

## The model in one paragraph

Every request resolves to a `Principal` (`id`, `name`, `scopes`,
`anonymous`, optional `tenant`). Every tool may declare `scopes` and/or
`public: true`. One shared decision - `gateway.decideToolCall(principal, tool)` -
decides every call, and `gateway.visibleTools(principal)` decides what appears
in `tools/list`, on the MCP card, in A2A and in WebMCP. There is no second,
surface-specific permission path.

## Principals

| Caller | `id` | scopes |
| --- | --- | --- |
| No credential, anonymous access permitted, with or without configured keys | `anon:sess:<hash>` (per transport session) or `anon:req:<uuid>` | `[]` |
| Valid API key | `key:<sha256-8>` | the key's `scopes`, or `['*']` when unset |
| OAuth client | `oauth:<clientId>` | granted scopes |
| Your `verify` / authenticators | whatever you return | whatever you return |

`name` is for humans in audit logs. Use `id` for ownership checks. Anonymous callers
receive no scopes. An intentionally public tool can still be called anonymously,
as can an unscoped tool when explicit policy is disabled. A scoped tool requires
an identity source at startup.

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

- `scopes: ['orders:read']` - the caller needs every listed scope (or `'*'`).
- `public: true` - explicitly open to everyone, including anonymous callers.
- Neither - callable by anyone in the default lenient mode. With
  `access.requireExplicitPolicy: true` the gateway refuses to start until the
  tool declares one of the two.

`auth.required: true` only closes the protocol endpoints (`/mcp`, `/a2a`) to
callers with no credential at all. Per-tool scopes are the fine-grained control
and apply even when `auth.required` is false.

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

Agents only see the tools they can call: `tools/list` is filtered per caller.
A direct call to a hidden tool is refused with an error that names the missing
scopes - it does not leak the tool's schema. With an empty tool list an agent
gets no tools, not a broken server.

## Startup validation

With `requireExplicitPolicy`:

- every tool must have `public: true` or non-empty `scopes`;
- if any tool is protected (or `auth.required` is set), at least one identity
  source must be configured (`keys`, `oauth`, `verify` or `authenticators`);
- the same rules apply to tools registered later through plugins.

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
  mcp: { tools: [{ name: 'list_orders', scopes: ['orders:read'], ... }] },
});
```

## Multi-tenant

Set `tenant` on the principal in your verifier. Approvals, A2A tasks and rate
limit keys can then be scoped per tenant; an approver from another tenant can
never decide an approval (see [approver-integration.md](approver-integration.md)).

## Testing your policy

`test/access-matrix.test.ts` in the repo is the executable version of this
document; `test/fixtures/quote-shop.ts` builds a small catalog to experiment
with. `npx agentgate check` reports tools that are protected but unreachable
(no identity source) before you deploy.
