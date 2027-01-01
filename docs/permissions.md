# Permissions

Control who can discover and call tools, read resources and manage tasks.

## The model in one paragraph

The gateway represents each caller as a `Principal` (`id`, `name`, `scopes`,
`anonymous`, optional `tenant`). By default every tool must declare
`public: true` or at least one scope. `gateway.decideToolCall(principal, tool)`
checks the caller's scopes, and `gateway.visibleTools(principal)` determines
which tools appear in discovery. Custom handlers can use the same decision
before invoking an operation. Always check that the caller may access the
specific record, even after a scope check succeeds.

The private [governance report](release-review.md) compares registered scopes
and approval rules across releases, including tools an anonymous caller cannot see.

## Principals

The TypeScript gateway resolves a credential to one principal. Give custom
identities a stable, globally unique `id`. Never take ownership from a
display name or a caller-supplied task field. See [Native identity](native-identity.md)
for the corresponding Python, .NET, Go and Rust APIs.

| Caller | `id` | Scopes |
| --- | --- | --- |
| No credential and anonymous access permitted | `anon:sess:<hash>` for a transport session or `anon:req:<uuid>` | `[]` |
| Valid API key | `key:<sha256-8>` | The key's `scopes`, or `['*']` when omitted |
| Built-in OAuth | `oauth:<opaque digest>` bound to issuer, client and approving identity or grant | Granted scopes |
| JWT | `jwt:<iss>#<sub>` | Verified scopes |
| Introspection with `sub` | `introspect-user:<authority>:<sub>` | Verified scopes |
| Introspection with only a username for the user | `introspect-username:<authority>:<username>` | Verified scopes |
| Client-only introspection | `introspect-client:<authority>:<client_id>` | Verified scopes |
| Your `verify` hook or custom authenticator | The ID you return | The scopes you return |

For introspection, `<authority>` is the Base64url-encoded SHA-256 digest
of the configured `namespace` or, by default, the endpoint string.
Use a stable namespace shared only by endpoints that represent the same
identity authority. Subject, username and client ID belong to distinct
sets even when the returned strings match. Changing the namespace or
changing a default endpoint can change ownership. Follow the
[ownership and consent checklist](migration.md) before migrating task data.

Explicitly set key scopes. For example, `scopes: []` authenticates a key
without granting any scoped operations. Omitting the field grants the key
a wildcard. Keys belong in server-side configuration.

### Authentication outcomes

- `auth.required: true` requires a credential for protocol calls such as
  `POST /mcp` and `POST /a2a`, including when `auth.verify` is the sole
  identity source. Missing credentials then get HTTP 401. On an open
  endpoint a request without credentials can use public operations.
- A supplied bearer token or API key must be recognized. If every identity
  source declines it, the request gets HTTP 401 even on an open endpoint.
- A provider failure that prevents verification returns HTTP 503 with
  `temporarily_unavailable`. Honor `Retry-After`. Examples include an
  unavailable key set with no valid cached keys, or an introspection
  service returning 429 or 5xx. A successful introspection response with
  `active: false` supplies no identity.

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
import { createAgentGateway } from '@bdbrown4/agentgate';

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

`auth.required` controls sign-in. Per-tool scopes apply independently.
A tool marked `requiresApproval: true` also needs an
[approval service](approver-integration.md). For a [federated import](federation.md#access-and-credentials),
choose either `public: true` or a nonempty `scopes` list. That importer
rejects declaring both. An upstream service credential never grants the
caller local permissions.

The gateway checks access before validating tool arguments. A tool hidden
from a caller returns the same JSON-RPC error as an unknown tool. The
application can still log a denied call using its audit hook.

## Resources and prompts

Declare `scopes` directly on a resource or prompt to filter the caller's
tool card, lists and reads. For example, a resource with
`scopes: ['library:read']` requires that scope or a wildcard. The scopes
are independent of any tool with a similar name. Omit the field for
public content. An empty scope array is a configuration error. A direct
read of a hidden resource or prompt returns the same `-32602` unknown-entry
error as a missing one. Register a replacement if its scopes change.

These checks decide who can use an entry. Only expose a resource this way
when every authorized caller should see the same data. For account-specific
records use a scoped tool that checks the record against the principal.

## A2A messages and tasks

`a2a.public` describes an open service in its agent card. To require
authentication, set `auth.required`. To require permissions on messages,
streaming, task reads **and cancellations**, set `a2a.scopes`. The gateway
also checks the current principal ID and tenant on saved tasks. A handler
that invokes a local MCP operation must enforce that tool's own scopes,
approval and record ownership as well.

| Situation | Behavior |
| --- | --- |
| New message without required A2A scopes | Request refused before the message handler runs. |
| Task read or cancellation after losing those scopes | `-32001`, the same result as an unknown task. |
| Missing task, wrong owner or changed tenant | `-32001` for the lookup. A supplied task ID cannot start arbitrary work. |
| Authorized task already completed, failed, canceled or rejected | Read returns the final task. Continuing it returns `-32004`. Canceling it returns `-32002`. |

Give an anonymous task a fresh, unguessable ID and protect it like a
credential. Other anonymous callers holding that ID can have access.
Use authenticated identities for private tasks. A custom `taskOwner`
callback must derive the stable principal ID from trusted task data.
Treat `onGetTask` as a read-only authorization path. The gateway can call
it on a continuation or before refusing cancellation of a final task.

For delegated tasks the gateway also resolves the current source, skill,
scopes and complete upstream endpoint. A cached final task still needs this
check. See [federation storage and cancellation](federation.md#resume-and-cancel-a-task)
and [the lifecycle tests](../sdks/typescript/test/a2a-lifecycle.test.ts).

## Reusable policy presets (`ToolPolicy`)

For hosts that need more than static scopes, the package exports `ToolPolicy`
and `policyPresets`. Apply this optional rule layer after the gateway's
own checks. Creating a `ToolPolicy` does not install it in the gateway.

```ts
import { ToolPolicy, policyPresets, type Principal } from '@bdbrown4/agentgate';

const policy = new ToolPolicy([
  policyPresets.readOnly('search_products'),
  policyPresets.bounded(3, 'create_quote'),   // three calls, then ask
  policyPresets.timeLimited(60_000, 'refund'), // allowed for one minute
  policyPresets.denied('delete_account'),
], { isReadOnly: tool => tool === 'search_products' });

function requestQuote(principal: Principal, createQuote: () => void) {
  const decision = policy.authorize('create_quote', principal);
  if (decision.effect === 'allow') createQuote();
  return decision;
}
```

### Act on the decision

1. Use `decide()` for a preview, for example to display a prompt. It never
   consumes a use or gives permission to act.
2. Call `authorize()` immediately before an effect. An `allow` from a
   matching rule records the use in the same synchronous step. A `deny`
   stops the action. An `ask` requires an independent human decision.
3. After an `ask`, verify the approval against the exact caller, tenant,
   tool and arguments. Recheck current access and the effective policy.
   If the approval was tied to a specific rule, pass that same rule to
   `consume(tool, principal, rule)` before acting and stop if it returns
   `false`. This method records use of a rule. It cannot establish that
   a human approved the call. For the gateway's built-in review flow, see
   [Human approvals](approver-integration.md).

Rules marked `readOnly` need an explicit `isReadOnly` classifier.
Classify reviewed operations by exact name. Without a positive match a
read rule grants nothing. A standalone policy rule with `scopes` compares
each literal scope against the principal's set. Gateway tool scopes have
their own wildcard handling.

### Precedence and lifetime

A paused policy denies everything. A matching deny wins over any allow.
Otherwise an exact tool name beats `'*'`, then the first matching rule
of equal specificity wins. The default is `ask` unless configured otherwise.
Once a rule expires (`expiresAt` in absolute milliseconds) or runs out
of uses, the next matching rule or the default takes over. A broad fallback
allow can therefore defeat the intended limit of a narrower rule.

`maxUses` counts all callers of that rule. `perPrincipal` keys usage by
principal ID. One `ToolPolicy` instance checks and increments synchronously.
Different instances and processes have independent counters. Use one
enforcement process or an atomic shared store at the operation boundary
when a limit must span workers.

`pause()`, `resume()`, `revoke(tool?)` and `addRule()` apply immediately.
`revoke(tool)` removes exact rules for the tool. `revoke('*')` clears
wildcard rules. `revoke()` clears everything. Presets include `readOnly`,
`askEveryTime`, `allowOnce`, `timeLimited(ms)`, `bounded(n)` and `denied`.

## Hiding vs refusing

`tools/list` returns the tools visible to this caller. An empty list is a
valid result. If the caller sends `tools/call` for a hidden tool, the gateway
returns JSON-RPC error `-32602` with `Unknown tool: <name>`, just as it would
for an unregistered name. The response echoes the requested name without
disclosing the required scopes or the input schema.

The same ordering applies to scoped resources and prompts. A hidden entry
and a missing one produce the same error, even if the caller sends malformed
arguments. For a visible prompt, pass an object such as
`{"day":"Friday"}` in `params.arguments`. Sending a string or array fails
with `-32602` before the prompt handler runs. The
[wire tests](../connect/gateway-conformance.py) check both request formats.

## Startup validation

The gateway checks configured tools at startup and checks new tools during
plugin or registry registration. Scoped tools and `auth.required: true`
always require at least one identity source in `auth.keys`, `auth.oauth`,
`auth.verify` or `auth.authenticators`.

Registration saves the approval and scope policy. If later code changes
the registered object, dispatch refuses the changed policy
(`ToolPolicyChangedError`). To replace a tool's policy, call
`gateway.registry.tools.unregister(name)` and register a new definition
so that validation runs again. For example, a shop can take two unscoped
tool implementations and assign their policies at startup.

```ts
import { createAgentGateway, type McpTool } from '@bdbrown4/agentgate';

function shopGateway(searchProducts: McpTool, listOrders: McpTool) {
  const key = process.env.AGENT_KEY;
  if (!key) throw new Error('Set AGENT_KEY');
  return createAgentGateway({
    site: { name: 'Shop', url: 'https://shop.example' },
    access: { requireExplicitPolicy: true },
    auth: { keys: [{ key, scopes: ['orders:read'] }] },
    mcp: { tools: [
      { ...searchProducts, public: true },
      { ...listOrders, scopes: ['orders:read'] },
    ] },
  });
}
```

### Migrating from 2.x

1. Declare an access policy on each tool, including [OpenAPI imports](openapi.md)
   and tools added by plugins.
2. To list outstanding declarations in a local migration environment, temporarily
   set `access: { requireExplicitPolicy: false }` and run `npx @bdbrown4/agentgate check`.
   In this compatibility mode, unscoped tools are callable by anyone who can
   use the protocol endpoint. The check warns about them by name. It exits
   successfully for warnings alone.
3. Remove the compatibility setting and run the check again. A missing policy
   now prevents startup. Exercise plugins that register tools after startup
   in your integration tests as well.

## Multi-tenant

Set `tenant` from verified claims or trusted server-side data. Task ownership
and [approval checks](approver-integration.md) use it alongside the principal
ID. A tenant change can invalidate prior access even for the same principal.

For verified bearer identities, the default principal quota and a policy
rule's `perPrincipal` counter both use the principal ID. Setting `tenant`
alone does not partition those counts. Assign distinct stable IDs when
identities need separate quotas, and isolate unrelated deployments with
different storage namespaces.

## Testing your policy

The [access matrix tests](../sdks/typescript/test/access-matrix.test.ts) exercise caller
permissions. The [policy configuration tests](../sdks/typescript/test/config-policy.test.ts)
cover registration. Try the [sample quote shop](../sdks/typescript/test/fixtures/quote-shop.ts)
to experiment with a small catalog.
