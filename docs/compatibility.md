# Protocol compatibility

What this gateway serves, what has been verified with independent clients, and
what is still open. Versions move; every claim here names the revision it was
tested at.

## Matrix

| Protocol | Version | Served | Verified with | Status |
|---|---|---|---|---|
| MCP | `2025-11-25` | yes | official `@modelcontextprotocol/sdk` 1.32.2 (its latest revision) | served: version negotiates, batches refused; unit-tested in `test/mcp.test.ts` |
| MCP | `2025-06-18` | yes | official `@modelcontextprotocol/sdk` 1.32.2 client | verified: catalog journey anonymously, quote journey with an API key |
| MCP | `2025-03-26`, `2024-11-05` | yes | - | served for backward compatibility; no independent client run |
| MCP | `2026-07-28` (newest) | yes | official `@modelcontextprotocol/client` 2.5.0 (the v2 line; dev dependency) | verified: `server/discover`, `tools/list`, `tools/call` and a multi-step MRTR approval journey, plus header/`_meta` negative cases and a v1 client on the same gateway (`test/mcp-v2-client.test.ts`) |
| A2A | `1.0` (default when the client sends `A2A-Version: 1.x`) | yes | official `@a2a-js/sdk` 1.3.0 client | verified: card negotiation, `SendMessage`, `SendStreamingMessage` and `GetTask` (test/independent-clients.test.ts) |
| A2A | `0.3.0` (legacy card at `/.well-known/agent.json`) | yes | official `@a2a-js/sdk` 1.3.0 (legacy compat client) | verified: `message/send` and `tasks/get` |
| WebMCP | proposal (`document.modelContext`) | script served | a real browser with the proposal API provided by the page | verified: tools register and execute through `/mcp` |

## How the journeys were driven

Independent clients, never the repository's own test client:

- MCP: `Client` + `StreamableHTTPClientTransport` (`test/independent-clients.test.ts`),
  and the v2 client `@modelcontextprotocol/client` 2.5.0 against `2026-07-28`
  (`test/mcp-v2-client.test.ts`).
- A2A: `ClientFactory` + `JsonRpcTransportFactory` with `legacyCompat: { enabled: true }`
  (`test/independent-clients.test.ts`).
- WebMCP: a page loading `/webmcp.js` in a real browser, with a stand-in
  `document.modelContext` (no shipping browser implements the proposal yet);
  tool execution went through the HTTP MCP endpoint and returned real results.

Both SDKs are dev dependencies only; the core has zero runtime dependencies.

## Version negotiation

- MCP: the server accepts the versions in `MCP_PROTOCOL_VERSIONS` and falls back
  to the default for unknown ones, per the MCP spec's negotiation rules.
- A2A: `A2A-Version` selects the wire format. Without it (or with `0.x`) the
  gateway speaks the 0.3 shapes and serves the 0.3 card; with `1.x` it serves
  the 1.0 card (`supportedInterfaces`) and reads/writes the 1.0 proto-JSON
  shapes (PascalCase methods, `TASK_STATE_*` / `ROLE_*` enums, oneof parts).
  Both formats are handled by the same code path, so ownership, scopes and
  errors are identical.

## Ending a session

MCP streamable HTTP lets a client end its session with `DELETE /mcp` and an
`mcp-session-id` header. The gateway only performs that deletion when
ownership is independently established:

- **Authenticated sessions** (API key, OAuth, or your own verifier): the
  `DELETE` succeeds only for the principal that created the session. Any other
  caller, and any caller with no credentials, gets `404` (or `405` when
  anonymous).
- **Anonymous sessions** (no credential presented): a session id is a shared
  bearer value, so two anonymous callers presenting the same id are
  indistinguishable and there is no independent ownership to verify. The
  gateway refuses the `DELETE` with `405` and the session ends by idle expiry
  instead.

Compatibility consequence: a client that sends `DELETE` for cleanup of an
anonymous session will see `405` instead of `204`. This is allowed by the MCP
spec (servers MAY reject `DELETE`), is safe to ignore, and does not affect the
session's usability - it simply expires on its idle timeout. Clients using
credentials are unaffected.

## Still open

- MCP `2026-07-28` `subscriptions/listen` (the long-lived stream that replaced
  HTTP GET and `resources/subscribe`) is not served; the gateway advertises no
  subscriptions capability and answers GET/DELETE with 405 for modern requests.
- A real target assistant (an actual MCP/A2A client outside this repository,
  such as a shipping agent product) has not been driven against the gateway in
  this environment; that remains the pass condition for the I1 gate.
