# Merchant console

An accessible reference console for a small retailer, built on AgentGate.
The merchant signs in, connects an assistant, grants read-only access,
previews and approves or declines a draft quote, inspects the receipt,
revokes access and deletes history - all in the browser, with no API keys,
code or terminal commands.

Everything is synthetic: users, catalog, stock and calendar slots are
generated in `data.ts`. The console app talks to a real AgentGate gateway
over its own MCP endpoint as the assistant's connection, so every
permission check (scope, revocation, approval) is enforced by the server,
not by the UI.

- `data.ts` - synthetic catalog, availability and merchant accounts
- `gateway.ts` - the gateway: connection tokens, catalog + calendar
  connectors (separate scopes), `create_quote` behind a human approval
- `console.ts` - the console pages (server-rendered HTML, no build step)
- `server.ts` - the demo HTTP server on http://127.0.0.1:3400

Run it:

```sh
node --experimental-strip-types examples/merchant-console/server.ts
```

The [end-to-end test](../../sdks/typescript/test/merchant-console.test.ts) drives the same server
over HTTP: both connectors, the approval of exactly one draft quote, the
single-use retry, revocation with a pending decision, and history deletion.
