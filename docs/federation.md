# Connect existing MCP servers and A2A agents

In TypeScript, `createFederatedGateway` adds selected remote tools and
skills to the gateway your clients already use. For discovery alone,
`aiCatalog.entries` can link to an external card so the client connects
directly. Federation routes calls through your application and applies its
access rules. For Python, Go, .NET and Rust, see [Native federation](native-federation.md).

Use the [release review guide](release-review.md) to compare selected operations
before startup and record which imports succeeded, failed or stayed disabled.

## Keep local handlers and add two services

This example keeps shop hours local, imports an inventory lookup from an
MCP server and delegates pickup planning to an A2A agent. Replace the URLs
and names with services and operations you have reviewed.

```ts
import { createFederatedGateway } from '@bdbrown4/agentgate/federation';

const hours = 'Friday, 3:30–6:30 p.m. Eastern';
const gateway = await createFederatedGateway({
  site: { name: 'Bakery', url: 'https://bakery.example' },
  mcp: {
    tools: [{
      name: 'get_hours',
      public: true,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => ({ content: [{ type: 'text', text: hours }] }),
    }],
  },
  a2a: {
    public: true,
    onMessage: () => ({
      kind: 'message', role: 'agent', messageId: crypto.randomUUID(),
      parts: [{ kind: 'text', text: hours }],
    }),
  },
}, {
  controls: {
    allowedOrigins: ['https://inventory.example', 'https://planning.example'],
  },
  mcp: [{
    namespace: 'stock',
    url: 'https://inventory.example/mcp',
    tools: { lookup: { public: true, annotations: { readOnlyHint: true, destructiveHint: false } } },
  }],
  a2a: [{
    namespace: 'planner',
    url: 'https://planning.example/a2a',
    version: '1.0',
    skills: ['pickup'],
    public: true,
  }],
});

export default gateway;
```

Mount the returned gateway with your existing adapter. Its `/mcp` endpoint
lists `get_hours` and `stock__lookup`. Calling `stock__lookup` sends the
validated arguments to the inventory server’s `lookup` tool. AgentGate
imports the selected tool schemas. It leaves upstream resources, prompts
and unselected tools out of the local registry.

**Publish your own hints.** Review each selected operation and set
`tools.<name>.annotations` locally. AgentGate discards upstream hints.
You can set `readOnlyHint`, `destructiveHint`, `idempotentHint` and
`openWorldHint`. The local hints appear in MCP discovery and the tool card.
WebMCP receives the local read-only hint. Hints grant no permissions.

AgentGate limits imported titles and skill names to 256 UTF-16 code units
and descriptions to 2,048 before adding routing instructions. It keeps up
to 32 skill tags of 128 code units each and flattens line breaks and control
characters to spaces. Still review the meaning of any text you publish.

The public Agent Card advertises `planner__pickup`. To delegate a new
message, set the following field on the A2A **message**.

```json
{ "metadata": { "agentgate.skill": "planner__pickup" } }
```

AgentGate removes the selector and `metadata.owner` before forwarding.
A new message without a selector goes to the local `onMessage`. An unknown
selector fails. Use a unique namespace per source within each protocol.
The double underscore separates the namespace from the upstream name.

## Control outbound connections

Set `controls` in the second argument to `createFederatedGateway`.
Keep the policy and its live switch on the server. For example, use these
controls with the two services above.

```ts
import type { FederationControls } from '@bdbrown4/agentgate/federation';

function controlsFor(readSwitch: () => Promise<boolean>): FederationControls {
  return {
    allowedOrigins: ['https://inventory.example', 'https://planning.example'],
    enabled: readSwitch,
    onEvent: event => console.info(JSON.stringify(event)),
  };
}
```

- **Destinations.** List exact HTTPS origins, including any non-default port.
  An empty list permits no destinations. AgentGate checks all sources before
  discovery and checks the origin again at dispatch. An origin does not add a
  service. Each source still needs a fixed URL and explicit tool or skill list.
  An invalid configuration rejects setup even if the switch is off.
- **Network.** Providing `allowedOrigins` selects an isolated Node HTTPS
  connection for each exchange. The socket uses the public-address resolver.
  Private or mixed public/private DNS answers and non-public IP literals are
  refused. TLS verification stays on. The transport refuses redirects,
  custom fetch functions and loopback mode. It requests uncompressed replies.
  This policy applies to AgentGate federation traffic only. Enforce independent
  network policy at the hosting layer if you need to restrict other code.
  Omitting the list uses the default Fetch transport or your own `fetch`
  callback. In that mode, your network or service binding must enforce any
  public-address requirement.
- **Emergency stop.** Supply a boolean or a function reading an operator-only
  switch. Only a literal `true` allows the next exchange. False, exceptions
  or an unavailable switch stop new requests. At startup, an off switch
  returns a gateway with local capabilities only. The startup check waits
  at most ten seconds or the shortest configured exchange deadline, whichever
  is shorter. A gateway started offline needs rebuilding to discover peers.
  With no sources configured the switch is never read.
- **While running.** The switch is checked for discovery, tool calls, A2A
  messages and tasks, and session cleanup. When service headers are configured
  it is checked both before and after acquiring them. Use a low-latency,
  shared source of truth for multiple workers. Disabling blocks new exchanges.
  It cannot recall work already sent. Previously imported tools may still
  appear in discovery. Rebuild to remove them. A warm gateway can resume
  after the switch is restored. Omitting the switch permits exchanges.
- **Monitoring.** `onEvent` receives only `protocol`, `namespace`, `operation`,
  `outcome` and `durationMs`. Choose short, non-sensitive namespaces.
  Outcomes are `ok`, `blocked`, `failed`, `timeout` or `cancelled`. A tool
  deadline reports `timeout`. A caller disconnect reports `cancelled`. Monitor
  unsuccessful exchanges and unexpected volume. The event covers the HTTP
  exchange and RPC envelope. A business tool may still decline a request
  after a successful exchange. A suppressed startup reports `startup` per
  configured source. The optional sink is best effort and never awaited.

## Access and credentials

- Choose exactly one policy for **each MCP tool** and **each A2A source**.
  Use `public: true` or a nonempty `scopes` list. Combining both fails
  federation setup. Scoped imports need a local identity source. Gateway
  A2A scopes also apply to messages, reads and cancellations. The agent
  card omits skills from scoped sources.
- Imported MCP tools use the gateway’s quotas, hooks, audits and approval
  checks. For example, `reserve: { scopes: ['stock:write'], requiresApproval: true }`
  needs a configured [approval service](approver-integration.md). Match
  `stock__reserve` in local policy.
- Use a source’s `headers` callback for service credentials. It runs for each
  outbound request, including discovery. Caller credentials and cookies stay
  local. Tool arguments, message parts and other message metadata can reach
  the selected service. Give that service identity only the permissions
  needed by the selected operations. Keep tenant-specific access checks at
  the service or in a local handler. Treat returned content as remote data.

## Protocols and tasks

Each source chooses its own upstream protocol. A local client's choice of
revision does not change this configuration.

| Upstream | Configuration and behavior |
| --- | --- |
| MCP Streamable HTTP | The default `protocolVersion: '2025-11-25'` starts with `initialize`. Discovery and each tool call have separate sessions. Set `protocolVersion: '2026-07-28'` for `server/discover` and per-request metadata. |
| A2A JSON-RPC | The default `version: '0.3'` uses `message/send`. Set `version: '1.0'` for `SendMessage`. Discovery reads `/.well-known/agent-card.json` or a same-origin `cardUrl`. The configured RPC URL stays fixed. |

MCP discovery follows up to 20 `tools/list` pages. Missing selections,
duplicate selected tools and repeated cursors fail discovery. When a
legacy server issues a session ID, the gateway attempts a separate,
time-limited DELETE after use, including on interruption. Cleanup is
best effort and does not determine whether a tool succeeded.

### MCP parameter headers

A selected **2026-07-28** upstream tool can request an extra header for
a named input. For example, consider this part of its `inputSchema`.

```json
{
  "type": "object",
  "properties": {
    "region": { "type": "string", "x-mcp-header": "Region" }
  }
}
```

A call with `{"region":"east"}` carries both the original JSON argument
and `Mcp-Param-Region: east` to that MCP server. An absent optional value
adds no header. AgentGate builds the protocol headers from the selected
tool and its arguments. The caller's HTTP headers and any `Mcp-Param-*`
values in a service header callback cannot override them. Legacy MCP
calls send the ordinary JSON arguments without the extra mapping.

- Use a unique HTTP token for each suffix. `Region` and `region` conflict.
  The annotation must sit on a named property, possibly under other
  named `properties`. A root annotation, array item, definition or
  conditional branch cannot select one argument reliably. An unsupported
  binding fails discovery of that tool.
- The leaf type must be `string`, `integer` or `boolean`. Integers must
  be in the safe range −9,007,199,254,740,991 through 9,007,199,254,740,991.
  Booleans serialize as `true` or `false`. Wrong value types fail the
  call before sending the tool request.
- Printable ASCII goes through unchanged unless padded with spaces or
  already enclosed in `=?base64?` and `?=`. Those strings and other
  Unicode text use UTF-8, standard padded Base64 and the same delimiters.
  For example, `é` becomes `=?base64?w6k=?=`.

Review these annotations like any other outbound data mapping. An HTTP
proxy may record headers. Keep private customer data and credentials out
of annotated arguments.

### Resume and cancel a task

Send `message.metadata["agentgate.skill"]` once to choose a skill.
A delegated response is a message or task. It can include an opaque
`agf-context-…` conversation handle and an `agf-task-…` task ID. Keep
the handles private and pass them back unchanged. Do not construct IDs,
send raw upstream IDs or use the reserved prefixes for local tasks.

| Goal | A2A 0.3 | A2A 1.0 | Parameter |
| --- | --- | --- | --- |
| Read the task | `tasks/get` | `GetTask` | `params.id` |
| Continue an active task | `message/send` | `SendMessage` | `params.message.taskId` |
| Continue the conversation | `message/send` | `SendMessage` | `params.message.contextId` |
| Request cancellation | `tasks/cancel` | `CancelTask` | `params.id` |

Keep the same caller, tenant and source. If you repeat the selector or
supply both IDs, they must refer to the same conversation. The gateway
rechecks current scopes, owner, tenant, skill and the complete configured
endpoint, including its path. A missing binding, removed route or changed
owner returns `-32001`. Stale delegated task IDs cannot fall through to
local handlers after a restart with federation disabled. For anonymous
work, possession of an opaque ID can grant access to another anonymous
request. Require sign-in for personal data.

Before a continuation, the gateway checks the task through the same read
path as a status lookup. Budget for a possible extra upstream request.
A stored task in `completed`, `failed`, `canceled` or `rejected` is final.
Even for a stored result, delegated access must still pass the read check.
An authorized read returns the stored final task. Continuing it returns
`-32004`. Canceling it returns `-32002` without sending a cancel operation.
An unavailable upstream during the check can return `-32603`.

Use an explicit cancellation request and check the returned state. Closing
a stream alone leaves accepted tasks running. Local handlers should observe
`ctx.signal`. A cancellation on another worker may reach shared state
before the running handler sees it. Coordinate long-running jobs through
your own job system and check state before performing side effects.
Cancellation cannot undo completed work. Local A2A streaming is available
for local handlers. Federation delegates a request and returns its result
without relaying the peer's event stream or importing linked agents.

### Share two kinds of state

Use the same public origin, base path, source configuration and identity
rules on every replica. Keep both kinds of state in a private namespace
for this deployment.

1. The gateway's `state` holds bindings from local handles to remote
   task or context IDs. A binding expires 24 hours after its last write.
2. The A2A `store` holds task snapshots and ownership. The default memory
   store is process-local. Set a retention period that fits your data.
   Retaining a snapshot beyond the binding lifetime cannot restore
   delegated access.

For example, given a shared [state adapter](multi-instance.md) called
`state` that supports atomic `add` and `compareAndSet`, include both
options in the **first** argument of `createFederatedGateway`.

```ts
import { createStateTaskStore, type StateStore } from '@bdbrown4/agentgate';

function sharedTaskOptions(state: StateStore) {
  return {
    state,
    a2a: { store: createStateTaskStore(state, { ttlSeconds: 86_400 }) },
  };
}
```

Merge the `store` field with your existing A2A handlers and scopes. Sharing
only the task store leaves other workers without the mapping. Sharing only
bindings leaves them without local task history or final snapshots.

## Startup and failure handling

Build once at startup. Use fixed HTTPS endpoints. For local HTTP tests,
omit `allowedOrigins` and set `allowLoopback: true` on each loopback
source. Keep this test configuration separate from production. The built-in
transport refuses redirects.
The default deadline is 10 seconds per HTTP exchange and responses are
limited to 4 MiB. Set `timeoutMs` per source to adjust the deadline.
The TypeScript MCP discovery sequence also has a total deadline of
30 seconds by default, replaced by the source's `timeoutMs` when set.

Discovery lists tools and reads cards without executing business actions.
An unavailable source, missing selection or name collision rejects setup.
To refresh a changed schema, build a replacement gateway and switch traffic
after discovery succeeds. Calls have no automatic retries. Check the
upstream outcome of a timed-out write before submitting it again.

See the [loopback interoperability tests](../sdks/typescript/test/federation-interop.test.ts)
and [mixed-language tests](../connect/federation-conformance.py) for
examples covering both protocol versions, parameter headers, approvals,
task routing and cross-worker handoffs.
