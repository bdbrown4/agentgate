# Protocol upgrades: MCP 2026-07-28 and A2A 1.0

AgentGate serves MCP `2026-07-28` and A2A `1.0` alongside older revisions.
Use the [protocol adoption policy](protocol-adoption.md) to choose an
integration and the [compatibility matrix](compatibility.md#matrix) to
check the client and revision you plan to deploy.

## What stays the same

Keep your registered tools, handler logic and access policies. Test each
client against the same operation and confirm that the caller sees the
same data and needs the same approvals after the upgrade. For older MCP
sessions, keep [sticky routing](multi-instance.md) across workers.

## MCP 2026-07-28

The same endpoint accepts both request formats. The
[v2 client tests](../sdks/typescript/test/mcp-v2-client.test.ts) cover modern discovery,
tool calls and approvals.

| Area | 2025 revisions | 2026-07-28 |
| --- | --- | --- |
| Sessions | `Mcp-Session-Id` header, per-session SSE stream | Each request is stateless. GET and DELETE return 405. |
| Headers | The gateway accepts requests without `MCP-Protocol-Version`. | Send `MCP-Protocol-Version` and `Mcp-Method`. Also send `Mcp-Name` for `tools/call`, `resources/read` and `prompts/get`. |
| Handshake | `initialize` | `server/discover` returns versions, capabilities, instructions and cache hints. Calls to `initialize` or `ping` return `-32601`. |
| Metadata | n/a | Send `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `_meta`. Completed results carry `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`. |
| Elicitation | `elicitation/create` over the request stream | Clients that advertise elicitation can receive `resultType: "input_required"` with `inputRequests.approval` and an opaque `requestState`. |
| Listings | `tools/list` etc. per session | Registry-backed per request, with cache hints on the cacheable verbs |
| Batches | JSON-RPC batching per revision | Still refused for `2025-06-18` and newer |

For modern requests, a method or name mismatch returns `-32020`, missing
`_meta` fields return `-32602`, and an unknown modern version returns
`-32022` with the supported list. AgentGate does not implement `subscriptions/listen`.

Share state for approvals that span requests. A continuation expires, can
be used once and is bound to the caller, tool and arguments. AgentGate
checks the approval store again before execution. Declining or cancelling
stops the call.

## A2A 1.0

Send `A2A-Version: 1.0` when fetching the agent card and calling the
endpoint. Without the header, AgentGate uses 0.3. The
[official client tests](../sdks/typescript/test/independent-clients.test.ts) exercise
both formats.

| Operation | A2A 0.3 | A2A 1.0 |
| --- | --- | --- |
| Send a message | `message/send` | `SendMessage` |
| Stream a reply | `message/stream` | `SendStreamingMessage` |
| Read a task | `tasks/get` | `GetTask` |
| Cancel a task | `tasks/cancel` | `CancelTask` |

For 1.0, read `supportedInterfaces` on the card and use the 1.0 task
states, roles and message parts. AgentGate [converts the message format](../sdks/typescript/src/surfaces/a2a-v1.ts)
before dispatching to the same handlers. Use streaming or task polling
for progress. AgentGate does not send push notifications.
