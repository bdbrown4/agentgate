# Follow a quote through MCP, WebMCP and A2A

You want a price for two sliced loaves. Which tool should the assistant see? Who can see stock? What if a client sends the wrong protocol revision? Start one [complete example bakery](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) and trace the requests below. Python, .NET, Go, Rust and TypeScript all serve the same examples. The server supplies the price. No operation in this walkthrough reserves inventory, creates an order or requests payment.

[Compare the result and observed state](contract-testing.md) in one test.
To see how the same idea works in a deployed application,
[follow Rustbelt’s quote](rustbelt-bakehouse.md).

## Set up one local server

Use the full example on `http://127.0.0.1:8000`. The smaller examples on port 8010 teach one handler and omit the staff data, pickup prompt and agent. Only run these requests against the example you started. The request blocks show the method, path, relevant headers and complete body. Your HTTP client supplies the host and body length.

| Start with | Then look for | What it tells you |
| --- | --- | --- |
| `GET /` | HTTP `Link` headers, HTML links and an explicit MCP address | How visitors and crawlers learn that a service exists |
| `GET /index.md` | Same address plus the pickup rule | What a text-only fetch can see |
| `GET /.well-known/ai-catalog.json` | The MCP entry pointing to `/mcp/server-card` | Which connection card the operator advertises |
| `GET /.well-known/mcp/server-card.json` | The same remote URL as `/mcp/server-card` | Where a client that checks the domain root can connect |
| `GET /.well-known/mcp-server-card.json` | Tools, resources and prompts visible to this caller | How the published contract compares with live lists |
| `GET /.well-known/agent-card.json` | Pickup skill and A2A endpoint | How to address a message to a separate agent |

The slash and hyphen in the two well-known card paths matter. A shared cache can reuse the connection card. It must keep the caller’s tool card and scoped lists private. Finding a URL leaves the client in control of deciding whether to connect.

## Get a price in the stateless MCP revision

This example uses `2026-07-28`. Send the protocol version in the HTTP header and in the request metadata. Send `Mcp-Method` on each request and `Mcp-Name` when addressing a specific tool, resource or prompt. The gateway checks that the headers and JSON agree.

```http
POST /mcp
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Protocol-Version: 2026-07-28
Mcp-Method: server/discover

{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

The result includes `supportedVersions`, `capabilities`, the host’s instructions and server identity. Look for `tools` under capabilities. Then ask for the visible list.

```http
POST /mcp
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Protocol-Version: 2026-07-28
Mcp-Method: tools/list

{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

An anonymous client sees `quote_cart`. Read its input schema. The quantity must be a whole number between 1 and 12. With `responseMode` set to `compact`, the merchant omits the pickup detail from the quote. The total still comes from the same handler.

```http
POST /mcp
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: quote_cart

{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"name":"quote_cart","arguments":{"quantity":2,"sliced":true,"responseMode":"compact"}}}
```

To send this block from a terminal, save its last line alone in `quote.json` and run

```sh
curl -i http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: quote_cart' \
  --data-binary @quote.json
```

Check the response media type first. For JSON, verify `id` equals `3`, look for a JSON-RPC `error`, then inspect `result.isError`. On success, `result.structuredContent` contains

```json
{"totalCents":2000,"currency":"USD","sliced":true}
```

That is **$20.00 USD**. Reading the result out of the structured field avoids parsing a display string. For this exercise a missing `detail` field is expected. Removing `responseMode` brings back `detail` with the value `Pickup only.`. See [tool inputs and results](native-tools.md) for the host-side handlers and projection.

## Compare callers

The next request uses the same stateless protocol. It names a staff tool without proving the caller’s identity.

```http
POST /mcp
Content-Type: application/json
Accept: application/json
Mcp-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: stock

{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"name":"stock","arguments":{}}}
```

The JSON-RPC error is `-32602` with `Unknown tool: stock`. Hidden and unregistered tools have the same response. The gateway checks visibility before validating the arguments of a hidden tool. Now supply the local test key from the server startup instructions. Replace `<reader>` with that value in your own client. Keep credentials out of examples, browser bundles and shared transcripts.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json
Mcp-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: stock

{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"name":"stock","arguments":{}}}
```

The `inventory:read` grant unlocks `stock`. The fixture returns `remaining: 8`. The caller can now discover `bakery://orders` and the `staff` prompt as well. The host can opt in to scopes on resources and prompts. Always declare a public or scoped policy for each tool.

## Follow a session-based client

Many clients use `2025-11-25`. The same server also accepts `2025-06-18`, `2025-03-26` and `2024-11-05`. Begin a separate authenticated session. Send `initialize` without a stateless request envelope.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json, text/event-stream

{"jsonrpc":"2.0","id":6,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"bakery-reader","version":"1.0.0"}}}
```

Read `result.protocolVersion` and the `Mcp-Session-Id` response header. Check that the negotiated version is one your client actually supports. The fixture accepts the requested one. Replace `<session>` below with the header value, keep the original credential and send the initialization notification without an ID. Expect HTTP 202 with no RPC reply.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Protocol-Version: 2025-11-25
Mcp-Session-Id: <session>

{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}
```

Use a resource to read policy and a prompt to prepare text. Neither invokes the quote handler.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json
Mcp-Protocol-Version: 2025-11-25
Mcp-Session-Id: <session>

{"jsonrpc":"2.0","id":7,"method":"resources/read","params":{"uri":"bakery://policy"}}
```

Expect `Pickup only.` in `result.contents[0].text`.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json
Mcp-Protocol-Version: 2025-11-25
Mcp-Session-Id: <session>

{"jsonrpc":"2.0","id":8,"method":"prompts/get","params":{"name":"plan","arguments":{"day":"Friday"}}}
```

Expect `Pickup on Friday` in `result.messages[0].content.text`. To see progress, use a client that accepts an event stream. Include a progress token that you can associate with the pending request.

```http
POST /mcp
Authorization: Bearer <reader>
Content-Type: application/json
Accept: application/json, text/event-stream
Mcp-Protocol-Version: 2025-11-25
Mcp-Session-Id: <session>

{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"quote_cart","arguments":{"quantity":2,"sliced":true},"_meta":{"progressToken":"loaves"}}}
```

This time the server returns `text/event-stream`. A `notifications/progress` event for `loaves` precedes the final response with ID `9`. An event stream may contain comments and multiple frames. Process complete events with a streaming parser. Calling `response.json()` on the whole stream loses this distinction.

When finished, close the authenticated session. Expect HTTP 204. The session ID identifies a conversation. Each request must still establish its own authority.

```http
DELETE /mcp
Authorization: Bearer <reader>
Mcp-Protocol-Version: 2025-11-25
Mcp-Session-Id: <session>
```

## Send a pickup message over A2A

The example exposes one skill with a fixed pickup answer. This lets you inspect both wire formats without a model account. Read the agent card with the same version selection you use for the POST. Without the version header the server accepts the 0.3 message format.

```http
POST /a2a
Content-Type: application/json
Accept: application/json

{"jsonrpc":"2.0","id":10,"method":"message/send","params":{"message":{"kind":"message","role":"user","messageId":"ask-1","parts":[{"kind":"text","text":"pickup"}]}}}
```

The reply has `result.role` equal to `agent`, a text part for display and a data part for the calling application. To try the 1.0 format, change the header, method, role and parts together.

```http
POST /a2a
Content-Type: application/json
Accept: application/json
A2A-Version: 1.0

{"jsonrpc":"2.0","id":11,"method":"SendMessage","params":{"message":{"role":"ROLE_USER","messageId":"ask-2","parts":[{"text":"pickup"}]}}}
```

Read `result.message.role` and `result.message.parts[1].data.pickup`. Expect `ROLE_AGENT` and `true`. For streamed replies, choose `message/stream` or `SendStreamingMessage` for that format and accept `text/event-stream`. Applications can return tasks for longer work. Keep the original authenticated principal when retrieving, extending or cancelling a task. See [A2A reply formats](a2a-reply.md) and [cross-worker task tests](../connect/tasks-conformance.py).

## Let the browser add one local tool

The full examples expose a classic script at `/webmcp.js` and a loader module at `/webmcp.mjs`. The module allows your page to limit registration and supply a tab-local callback. Place this code inside a module on that same origin.

```js
import { loadWebMcp } from '/webmcp.mjs';

const page = new AbortController();
await loadWebMcp({
  signal: page.signal,
  allow: ['quote_cart'],
  async extend(bridge) {
    if (!bridge.has('quote_cart')) return;
    await bridge.register({
      name: 'get_draft',
      description: 'Read the unsent quantity from this tab.',
      inputSchema: { type: 'object', additionalProperties: false },
      annotations: { readOnlyHint: true },
    }, () => ({ quantity: 2 }));
  },
});
window.addEventListener('pagehide', () => page.abort(), { once: true });
```

The sample returns a fixed draft quantity of two. Replace it with a read from your page state. `get_draft` exists only in that tab. The public MCP list stays unchanged. When a provider is available, the loader selects `window.toolManager`, `document.modelContext` or `navigator.modelContext` in that order. With none, the managed loader has no tools to register. It skips the classic script fetch. A manually fetched script alone cannot supply a missing browser provider.

To inspect the result in a browser, use `ToolSource` when available or the earlier `document.modelContext.getTools()` API. [Browser results](compatibility.md#webmcp-browser-results) show which schemas and hints survived registration for this quote. Keep the price and side-effect assertions independent of these hints.

## Check what you proved

The [HTTP replay](../connect/guide_wire.py) reads these exact request blocks and replays them against each [installed example](../connect/gateway-conformance.py). The [client exercise](../connect/client-interop.mjs) uses the official JavaScript clients separately. The [browser exercise](../connect/browser-conformance.mjs) uses isolated Chromium pages with test implementations of the provider interfaces. That verifies registration and cleanup behavior under those interfaces. Browser availability depends on the host.

[Doctor](native-doctor.md) checks the discovery path and tool listing without ordering anything. It does not run these business calls. For a disagreement between an advertisement and a live tool, compare the same caller, version and base path before changing the gateway.
