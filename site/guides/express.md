# Express

Install AgentGate as middleware to add discovery documents and protocol endpoints beside your current Express routes. The middleware checks whether the incoming URL belongs to the gateway. Other requests continue to the next handler.

## Mount at the root

In the [quickstart](/docs/quickstart/) project, install Express and save the example below as `app.ts`. Existing Express apps can reuse their current dependency.

```sh
npm install express
npm install -D @types/express
```

```ts
import express from 'express';
import { expressMiddleware } from '@bdbrown4/agentgate/express';
import { gateway } from './agentgate.config.ts';

export const app = express();
app.use(expressMiddleware(gateway));
app.use(express.json());
app.get('/', (_req, res) => {
  res.type('text').send('Harbor Library');
});
app.listen(3000, '127.0.0.1');
```

Start the server with `node --experimental-strip-types app.ts`. Stop any other server using port 3000 first.

Order matters. AgentGate reads the original Node request stream. Place its middleware before `express.json()`, form parsers and catch-all handlers that would consume the body or return HTML.

Express shares the [Node adapter](/docs/node/) upload limits and disconnect signal. Set `requestBodyTimeoutMs` in the second argument to `expressMiddleware` to change the 30-second upload timeout. When stopping the app, call `gateway.mcpRuntime?.closeAll()` before waiting for the listener to close. Otherwise an idle session stream can hold the connection open.

## Put gateway routes under a prefix

When an existing route uses `/health` or `/agents`, create a gateway with `basePath: '/agent'`. Replace the gateway import in the previous example with this block. Keep `app.use(expressMiddleware(gateway))` at the root.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';
import { library } from './agentgate.config.ts';

const gateway = createAgentGateway({ ...library, basePath: '/agent' });
```

The endpoint becomes `/agent/mcp`. The middleware inspects Express’s `originalUrl`, so mounting under a prefix alone will not change the URLs the gateway serves and advertises. Set the prefix in one place.

## Verify both sides of the app

For the unprefixed example, request the host homepage, an SDK document and a tool list.

```sh
curl -sS http://127.0.0.1:3000/
curl -sS http://127.0.0.1:3000/agents.md
curl -sS http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Expect the original homepage, a Markdown guide and JSON containing `get_hours`. If reads work but POST hangs, look for a parser that consumed the request. If the host page works but no agent finds the service, [add discovery metadata](/docs/discovery/) to the host response.

The [complete Express example](https://github.com/bdbrown4/agentgate/tree/main/examples/express) demonstrates how to merge links, serve page content and register tools together.
