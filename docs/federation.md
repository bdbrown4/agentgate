# Connect existing MCP servers and A2A agents

Since AgentGate 3.1, `createFederatedGateway` adds selected remote tools and
skills to the gateway your clients already use. For discovery alone,
`aiCatalog.entries` can link to an external card so the client connects
directly. Federation routes calls through your application and applies its
access rules.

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

**Review hints when upgrading.** An upstream server cannot decide which
tools your clients should treat as read-only or destructive. Earlier versions
copied the upstream MCP annotations. They are now omitted by default. Set
`tools.<name>.annotations` in your own configuration after reviewing the
operation. The local hints appear in MCP discovery and the tool card.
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

AgentGate removes the selector before forwarding. A new message without a
selector goes to the local `onMessage`. An unknown selector fails. Use a
unique namespace per source within each protocol. The double underscore
separates the namespace from the upstream name.

## Control outbound connections

In 3.2, set `controls` in the second argument to `createFederatedGateway`.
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
  Omitting the list preserves the 3.1 transport, including service bindings.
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

- Declare `public: true` or nonempty `scopes` for **each MCP tool** and
  **each A2A source**. Scoped imports require a local identity source.
  Local A2A scopes also apply. Scoped remote skills stay off the public card.
- Imported MCP tools use the gateway’s quotas, hooks, audits and approval
  checks. For example, `reserve: { scopes: ['stock:write'], requiresApproval: true }`
  needs a configured [approval service](approver-integration.md). Match
  `stock__reserve` in local policy.
- Use a source’s `headers` callback for service credentials. It runs for each
  outbound request, including discovery. Caller credentials and cookies stay
  local. Tool arguments, message parts and other message metadata can reach
  the selected service. Only send data that service should receive.

## Protocols and tasks

| Upstream | Connection |
| --- | --- |
| MCP Streamable HTTP | `protocolVersion` defaults to `2025-11-25` with initialization. Select `2026-07-28` for `server/discover`. Each legacy call gets a fresh connection. |
| A2A JSON-RPC | `version` defaults to `0.3`. Select `1.0` independently of the caller’s version. Discovery reads `/.well-known/agent-card.json` or a same-origin `cardUrl`. |

Use the returned task ID for status checks and cancellation. Send the local
task or context ID to continue a conversation. Each mapping lasts 24 hours
from its last write. The gateway checks the original caller and tenant for
authenticated requests. Keep IDs private, especially for anonymous users
whose ID grants access. Use shared [state](multi-instance.md) across
replicas or restarts.

Delegation returns a message or task. This release does not relay upstream
event streams or recursively import linked agents.

## Startup and failure handling

Build once at startup. Use fixed HTTPS endpoints. For local HTTP tests,
set `allowLoopback: true` on each loopback source. Redirects are refused.
The default deadline is 10 seconds per HTTP exchange and responses are
limited to 4 MiB. Set `timeoutMs` per source to adjust the deadline.

Discovery lists tools and reads cards without executing business actions.
An unavailable source, missing selection or name collision rejects setup.
To refresh a changed schema, build a replacement gateway and switch traffic
after discovery succeeds. Calls have no automatic retries. Check the
upstream outcome of a timed-out write before submitting it again.

See the [loopback interoperability tests](../test/federation-interop.test.ts)
for examples covering both protocol versions, approvals and task routing.
