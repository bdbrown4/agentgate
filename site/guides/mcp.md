# MCP

Use the Model Context Protocol when a client needs to inspect a tool’s contract, call it with arguments and read the result. AgentGate serves MCP over Streamable HTTP at `/mcp` by default. The [quickstart](/docs/quickstart/) supplies the server for these requests.

To count discovery, tool listings and successful calls in your own application logs, enable [MCP connection analytics](/docs/mcp-analytics/). The guide covers all five SDKs.

## Choose the request format

Read `/mcp/server-card` and look under `remotes` for the endpoint and supported versions. A client and server need a shared revision. The [compatibility matrix](/docs/compatibility/) tracks tested revisions.

| Client | Start with | Carry on later requests |
| --- | --- | --- |
| `2026-07-28` | `server/discover` | Matching version, method and client capabilities on every request |
| `2025-11-25` and earlier supported releases | `initialize` then `notifications/initialized` | Negotiated version, session ID when issued and the same caller identity |

## Discover and call a tool

Save this client as `visit.mjs`. With the local gateway running, execute `node visit.mjs`. It requests JSON so the short example can decode each response directly.

```js
const endpoint = 'http://127.0.0.1:3000/mcp';
const version = '2026-07-28';

async function rpc(method, params = {}) {
  const id = crypto.randomUUID();
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'MCP-Protocol-Version': version,
    'Mcp-Method': method,
  };
  if (method === 'tools/call') headers['Mcp-Name'] = params.name;
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const response = await fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta } }),
  });
  const body = await response.json();
  if (!response.ok || body.id !== id || body.error) {
    throw new Error(body.error?.message ?? 'Unexpected MCP response');
  }
  return body.result;
}

const server = await rpc('server/discover');
console.log(server.instructions);
const { tools } = await rpc('tools/list');
if (!tools.some(tool => tool.name === 'get_hours')) {
  throw new Error('Hours lookup is unavailable to this caller');
}
const result = await rpc('tools/call', {
  name: 'get_hours', arguments: { day: 'Sunday' },
});
if (result.isError) throw new Error(result.content[0].text);
console.log(result.structuredContent);
```

The last line prints Sunday’s hours, `12:00` to `16:00` in `America/New_York`. Compare that result with the Saturday answer from the quickstart. The gateway checks that the headers and body agree. For `prompts/get` send the prompt name as `Mcp-Name`. For `resources/read` send the resource URI.

## Keep older clients working

Older clients send an `initialize` request. A typical request body looks like this.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-11-25",
    "capabilities": {},
    "clientInfo": { "name": "visit-planner", "version": "1.0.0" }
  }
}
```

Check the returned `protocolVersion` against your client’s supported versions. Send `notifications/initialized` as a notification without an ID. Reuse the `Mcp-Session-Id` response header for that session’s requests. Sessions live in process memory, so route subsequent requests to the same worker. On a lost session, reconnect before deciding whether a failed action is safe to repeat.

### Bound legacy session state

TypeScript accepts `mcp.maxSessions` (default 1,000 per process) and `mcp.maxSessionsPerPrincipal` (default 100). All anonymous sessions count toward one group. At capacity, the caller can replace its own least recently used idle session. Active calls and open streams keep their slots. If no slot can be freed, initialization returns `-32000` without a session ID. Dispose of stale clients and retry with backoff. On shutdown, call `gateway.mcpRuntime?.closeAll()` before waiting for open connections to finish.

For protocol revisions before `2025-06-18`, a JSON-RPC batch may contain 1–256 entries. Each entry spends one rate-limit unit, including notifications. The gateway reserves the full cost before dispatch. An HTTP 429 means none of that batch ran. Send individual requests on newer revisions. Use a string ID for a counter larger than JavaScript’s safe integer range.

## Read results and failures

A successful response can have both `content` for readers and `structuredContent` for code. Declaring an `outputSchema` lets the gateway validate the successful data. You can also [offer a compact result](/examples/catalog/) without removing information from the default answer.

| What came back | What to check |
| --- | --- |
| HTTP 400 with a metadata error | Match the version in the header and `params._meta`, then check method and name |
| HTTP 401 | Present the credentials required for this endpoint |
| JSON-RPC `error.code` of `-32602` | Compare the name and arguments with the caller’s `tools/list` |
| `result.isError` | Inspect the tool message for a business failure or pending review before continuing |
| `result.resultType` of `input_required` | Follow the input request and keep its continuation state. A person may still need to approve. |

Clients that accept both JSON and `text/event-stream` must inspect the response content type. Consume SSE frames until the matching response ID arrives. A progress event is an update, so wait for the final result. On the server, forward `ctx.signal` to cancellable work and use `ctx.progress?.(done, total, message)` for long requests that support progress.

In the TypeScript audit hook, an interrupted tool call reports `ok: false` and `cancelled: true`. Check the operation status before retrying a write. Cancelling an HTTP response cannot roll back a completed business action.

For generated browser tools, [WebMCP](/docs/webmcp/) already handles both response types. For a remote client, use a protocol library that implements the revisions you support.
