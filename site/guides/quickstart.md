# Quickstart

Build a local gateway with the TypeScript SDK that answers a question about library hours. You’ll list a tool, call it and check both the human-readable answer and the structured result. You can run the entire exercise without a model account, database or API key.

Using Python, .NET, Go or Rust? [Choose your language](/docs/languages/) to host a public gateway, connect a private tool service or run Doctor in your application’s language.

## Install the package

Use Node.js 22.6 or later. The following commands start a new ESM project. In an existing ESM project, run only the install command.

```sh
mkdir library-gateway
cd library-gateway
npm init -y
npm pkg set type=module
npm install @bdbrown4/agentgate@4.4.0
```

## Define the operation

Create `agentgate.config.ts` at the project root. A fixed schedule makes this first result easy to check. For a real branch, use the same source as your website and account for holiday closures.

```ts
import { createAgentGateway, defineConfig } from '@bdbrown4/agentgate';

export const library = defineConfig({
  site: { name: 'Harbor Library', url: 'http://127.0.0.1:3000' },
  surfaces: { a2a: false },
  guides: { agents: true, agentsMarkdown: true, llmsTxt: true },
  mcp: {
    instructions: 'Use get_hours for regular hours. Holidays may differ.',
    tools: [{
      name: 'get_hours',
      description: 'Get regular Saturday or Sunday hours in local time.',
      public: true,
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: { day: { type: 'string', enum: ['Saturday', 'Sunday'] } },
        required: ['day'],
        additionalProperties: false,
      },
      handler({ day }: { day: 'Saturday' | 'Sunday' }) {
        const open = day === 'Saturday' ? '09:00' : '12:00';
        const close = day === 'Saturday' ? '17:00' : '16:00';
        const timeZone = 'America/New_York';
        return {
          content: [{ type: 'text', text: `${day} ${open}–${close} Eastern` }],
          structuredContent: { day, open, close, timeZone },
        };
      },
    }],
  },
});

export const gateway = createAgentGateway(library);
```

`library` holds the configuration reused in the other guides. `gateway` is the running instance. `public: true` allows anonymous calls. The annotations tell clients the operation reads information and can be repeated. [Tool policies](/docs/concepts/) govern who can use it.

## Check and serve

Run these commands from the project root. The CLI imports your configuration, so use a trusted project directory.

`check` inspects the loaded configuration. For an end-to-end rehearsal, `simulate` calls the tools returned by the anonymous MCP listing and sends an A2A message when A2A is enabled. Here it uses the first allowed day, Saturday, and skips A2A. **Use fixture handlers and isolated data for simulation.** The server runs on loopback, but the handlers can still write to a database or contact an external service.

```sh
node --experimental-strip-types node_modules/@bdbrown4/agentgate/bin/agentgate.js check
node --experimental-strip-types node_modules/@bdbrown4/agentgate/bin/agentgate.js simulate
node --experimental-strip-types node_modules/@bdbrown4/agentgate/bin/agentgate.js serve
```

On Node versions with type stripping enabled by default, `npx @bdbrown4/agentgate check` and `npx @bdbrown4/agentgate serve` are equivalent. Leave the server running. Open `http://127.0.0.1:3000/agents` for the generated guide or connect an MCP client to `http://127.0.0.1:3000/mcp`.

## List and call the tool

In a second terminal, send a JSON-RPC request with curl. These short requests exercise the gateway’s sessionless compatibility path. See [MCP](/docs/mcp/) for versioned requests.

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Find `get_hours` under `result.tools`. Its schema offers the two weekend days. Now request Saturday.

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_hours","arguments":{"day":"Saturday"}}}'
```

Expect the response ID to match the call. A calendar client can use `structuredContent.close` without parsing the sentence.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "content": [{ "type": "text", "text": "Saturday 09:00–17:00 Eastern" }],
    "structuredContent": {
      "day": "Saturday",
      "open": "09:00",
      "close": "17:00",
      "timeZone": "America/New_York"
    }
  }
}
```

Change `Saturday` to `Friday`. The gateway rejects the input with JSON-RPC code `-32602` before the schedule handler runs. If you receive HTML, check the port and the `/mcp` path. The root page can return 404 because this project only serves gateway routes.

## Take it further

Stop the CLI server with Ctrl+C before starting a framework example on the same port. [Mount the gateway](/docs/node/), [add discovery links](/docs/discovery/) or [verify the result in a test](/examples/verification/). Before deploying, replace the loopback URL with the public origin clients should use.

If you add another way to ask for opening hours, [test the same answer on every route](/docs/contract-testing/). For bookings, [give retries a shared transaction claim](/docs/transactions/) and test an interrupted response. Once the gateway is live, [count listings and calls](/docs/mcp-analytics/) in your existing monitoring system.

For a data-only configuration you can use in another language, follow the [portable project guide](/docs/native-cli/). On this checkout, `--portable` selects `agentgate.config.json` and leaves the module above untouched.

If you prefer an interactive starter, run `npx @bdbrown4/agentgate init --guided` in a new directory. It creates its own configuration and leaves existing configuration files intact.
