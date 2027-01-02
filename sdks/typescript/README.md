# AgentGate for TypeScript

[Documentation](https://bdbrown4.github.io/agentgate/) · [Try Doctor](https://bdbrown4.github.io/agentgate/doctor/) · [All five SDKs](https://github.com/bdbrown4/agentgate/tree/main/sdks) · [MIT](./LICENSE)

**How much for two loaves, both sliced?** An assistant needs the right loaf,
the slicing option, a pickup date and an exact price. At Rustbelt Bakehouse
the storefront's own pricing code returned a $20 quote. Nothing was reserved
or charged. The shopper still had to approve payment.

AgentGate connects that application code to agents. Define the tools, schemas
and access rules you want to expose. Run the gateway in your Node.js process,
then check discovery from the outside with the Doctor CLI. This package has
zero runtime dependencies.

**Running payments?** Before deploying 4.4.1, drain older workers and
follow the [payment rollout steps](https://bdbrown4.github.io/agentgate/docs/migration/)
for outstanding charges and AP2 consent records.

**Upgrading from 3.x to 4.x?** Read the [4.0 migration guide](https://bdbrown4.github.io/agentgate/docs/migration/)
before deploying. Review identity mappings and custom stores. Stop older workers
that share a journal or payment store before starting a 4.0 worker.

Use `runReadOnlyContract` from `@bdbrown4/agentgate/testing` to [check one read-only operation](https://bdbrown4.github.io/agentgate/docs/contract-testing/) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `TransactionJournal` from `@bdbrown4/agentgate/transactions` to [share one approved purchase across routes](https://bdbrown4.github.io/agentgate/docs/transactions/). In a disposable fixture, `runTransactionContract` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

Use `assessSearchQuality` or `npx @bdbrown4/agentgate doctor --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Run a local gateway

Use Node.js 22.6 or later in an ESM project. Install [the TypeScript package
from npm](https://www.npmjs.com/package/@bdbrown4/agentgate) and create a starter.

```sh
npm install @bdbrown4/agentgate@4.4.1
npx @bdbrown4/agentgate init
```

In `agentgate.config.ts`, replace the placeholder `site.name` with a name
such as `Example Shop` and set `site.url` to `http://127.0.0.1:3000`.
If your Node 22 release needs `--experimental-strip-types`, use the
[explicit Node commands](https://bdbrown4.github.io/agentgate/docs/quickstart/#check-and-serve).

```sh
npx @bdbrown4/agentgate check
npx @bdbrown4/agentgate serve
```

Open `http://127.0.0.1:3000/llms.txt` to see the discovery links. Connect
an MCP client to `http://127.0.0.1:3000/mcp` and list tools to see `search_products`.
The starter serves gateway routes only. The homepage at `/` returns 404
until you mount the gateway in a site.

## Mount it in an existing application

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway({
  site: { name: 'My shop', url: 'http://127.0.0.1:3000' },
  mcp: {
    tools: [{
      name: 'get_store_hours',
      public: true,
      description: 'Read our regular hours in Eastern time.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => ({
        content: [{ type: 'text', text: 'Monday through Friday, 9 am to 5 pm Eastern.' }],
      }),
    }],
  },
});

export function handle(request: Request) {
  return gateway.handle(request);
}
```

Set `site.url` to the real origin before deploying. Use `public: true` only
for information anyone may read. For private actions, configure an identity
source and explicit scopes. The [permissions guide](https://bdbrown4.github.io/agentgate/docs/permissions/)
covers restricted tools, prompts and resources.

## Verify discovery and connection

```sh
npx @bdbrown4/agentgate doctor https://your-site.example --front-door
```

Doctor reports what a machine can discover, what survives a text-only fetch
and whether an MCP client can connect. By default it does not run business
tools. A passing report cannot guarantee that a particular assistant will
select or connect to your gateway.

For a local stdio server that you trust, supply its startup command after `--`.

```sh
npx @bdbrown4/agentgate doctor --stdio --expect-tools lookup -- node ./server.mjs
```

## Choose the integration

- [Upgrading from 3.x](https://bdbrown4.github.io/agentgate/docs/migration/) covers identity, custom stores and checkout. Stop all older writers before starting 4.x workers that share a journal or payment store.
- [Remote MCP and WebMCP](https://bdbrown4.github.io/agentgate/docs/webmcp/) share tool definitions. The browser can add page-local tools.
- [API reference](https://bdbrown4.github.io/agentgate/reference/) includes the Node, Next.js and Express adapters, state stores, federation and Doctor.
- [Protocol adoption](https://bdbrown4.github.io/agentgate/docs/protocol-adoption/) distinguishes stable features from experimental commerce integrations.
- [Source and contribution guide](https://github.com/bdbrown4/agentgate/blob/main/CONTRIBUTING.md) explains how to build, test and package from source.

## MCP connection analytics

Use [`createMcpAnalytics`](https://bdbrown4.github.io/agentgate/docs/mcp-analytics/) to
count discovery, initialization, tool lists and tool calls. Send increments
to your application's logger or inspect hourly totals in memory. The
gateway separates successful calls, errors, pending approvals and
cancellations. This feature is off by default. The SDK sends no telemetry
to an external service.
