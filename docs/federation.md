# Connect existing MCP servers and A2A agents

In AgentGate 3.1, `createFederatedGateway` adds selected remote tools and
skills to the gateway your clients already use. For discovery alone,
`aiCatalog.entries` can link to an external card so the client connects
directly. Federation routes calls through your application and applies its
access rules.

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
  mcp: [{
    namespace: 'stock',
    url: 'https://inventory.example/mcp',
    tools: { lookup: { public: true } },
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
imports the selected tool schemas and annotations. It leaves upstream
resources, prompts and unselected tools out of the local registry.

The public Agent Card advertises `planner__pickup`. To delegate a new
message, set the following field on the A2A **message**.

```json
{ "metadata": { "agentgate.skill": "planner__pickup" } }
```

AgentGate removes the selector before forwarding. A new message without a
selector goes to the local `onMessage`. An unknown selector fails. Use a
unique namespace per source within each protocol. The double underscore
separates the namespace from the upstream name.

## Access and credentials

- Declare `public: true` or nonempty `scopes` for **each MCP tool** and
  **each A2A source**. Scoped imports require a local identity source.
  Local A2A scopes also apply. Scoped remote skills stay off the public card.
- Imported MCP tools use the gateway’s quotas, hooks, audits and approval
  checks. For example, `reserve: { scopes: ['stock:write'], requiresApproval: true }`
  needs a configured [approval service](approver-integration.md). Match
  `stock__reserve` in local policy. Remote hints grant no permissions.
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
