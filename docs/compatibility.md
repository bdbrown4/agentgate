# Protocol compatibility

What this gateway serves, what has been verified with independent clients, and
what is still open. Versions move; every claim here names the revision it was
tested at.

## Matrix

| Protocol | Version | Served | Verified with | Status |
|---|---|---|---|---|
| MCP | `2025-11-25` (default) | yes | official `@modelcontextprotocol/sdk` 1.32.2 (its latest revision) | served: version negotiates, batches refused; unit-tested in `test/mcp.test.ts` |
| MCP | `2025-06-18` | yes | official `@modelcontextprotocol/sdk` 1.32.2 client | verified: catalog journey anonymously, quote journey with an API key |
| MCP | `2025-03-26`, `2024-11-05` | yes | - | served for backward compatibility; no independent client run |
| MCP | `2026-07-28` | **no** | - | not implemented: no released SDK or independent client supports it yet (sessions, elicitation / `InputRequiredResult`, negotiation, list changes) - see `docs/protocol-upgrades.md` |
| A2A | `0.3.0` (legacy card) | yes | official `@a2a-js/sdk` 1.3.0 (legacy compat client) | verified: `message/send` and `tasks/get` |
| A2A | `1.0` | **no** | - | not implemented; an `A2A-Version: 1.x` request is rejected with JSON-RPC `-32004` |
| WebMCP | proposal (`document.modelContext`) | script served | a real browser with the proposal API provided by the page | verified: tools register and execute through `/mcp` |

## How the journeys were driven

Independent clients, never the repository's own test client:

- MCP: `Client` + `StreamableHTTPClientTransport` (`test/independent-clients.test.ts`).
- A2A: `ClientFactory` + `JsonRpcTransportFactory` with `legacyCompat: { enabled: true }`
  (`test/independent-clients.test.ts`).
- WebMCP: a page loading `/webmcp.js` in a real browser, with a stand-in
  `document.modelContext` (no shipping browser implements the proposal yet);
  tool execution went through the HTTP MCP endpoint and returned real results.

Both SDKs are dev dependencies only; the core has zero runtime dependencies.

## Version negotiation

- MCP: the server accepts the versions in `MCP_PROTOCOL_VERSIONS` and falls back
  to the default for unknown ones, per the MCP spec's negotiation rules.
- A2A: the card declares `protocolVersion: 0.3.0`. The `A2A-Version` header is a
  hint; a major version this endpoint does not serve (1.x) is rejected
  explicitly instead of being answered with a half-working response.

## Still open

- MCP `2026-07-28`: not implemented.
- A2A `1.0`: not implemented.
- A real target assistant (an actual MCP/A2A client outside this repository,
  such as a shipping agent product) has not been driven against the gateway in
  this environment; that remains the pass condition for the I1 gate.
