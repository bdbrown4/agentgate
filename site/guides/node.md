# Node.js

Use `nodeHandler` to serve a configured gateway with Node’s built-in HTTP server. This example reuses the [quickstart](/docs/quickstart/) configuration. Stop the CLI server before binding the same port.

## Run a dedicated server

Save as `server.ts` next to `agentgate.config.ts`.

```ts
import { createServer } from 'node:http';
import { nodeHandler } from '@bdbrown4/agentgate/node';
import { gateway } from './agentgate.config.ts';

const server = createServer(nodeHandler(gateway));
server.listen(3000, '127.0.0.1', () => {
  console.log('Harbor Library at http://127.0.0.1:3000/agents');
});
```

```sh
node --experimental-strip-types server.ts
```

Open `/agents` to read the guide. `GET /health` reports the configured site name. `POST /mcp` accepts the [same call](/docs/mcp/) as the CLI. A dedicated server returns 404 for unrelated routes.

## Share a listener with an existing app

Create the adapter once. Pass requests for registered paths to it before reading the body. The request URL may include a query string, which `matchesPath` handles.

```ts
import { createServer } from 'node:http';
import { nodeHandler } from '@bdbrown4/agentgate/node';
import { gateway } from './agentgate.config.ts';

const handle = nodeHandler(gateway);
createServer((req, res) => {
  if (gateway.matchesPath(req.url ?? '/')) return handle(req, res);
  if (req.url === '/' && req.method === 'GET') {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Harbor Library');
  }
  res.writeHead(404).end();
}).listen(3000, '127.0.0.1');
```

Replace the last two branches with your current application handler. Confirm that its homepage remains reachable after the change. If you need lower-level access, `toWebRequest` and `writeWebResponse` expose the conversion steps individually.

## Deploy behind a proxy

Set `site.url` to the public origin and configure your proxy to preserve the request path and stream responses. The Node adapter uses the connection’s scheme and Host by default. Enable `nodeHandler(gateway, { trustProxy: true })` only when a trusted proxy controls the forwarded host and scheme. `rateLimit.trustProxy` separately controls how the gateway reads forwarded client addresses.

The adapter buffers incoming request bodies up to 1 MiB. The dedicated handler returns HTTP 413 for larger bodies. For large documents, pass an authorized record identifier and load the data in application code. The outgoing response is streamed, so check for proxy buffering when progress events arrive together.

Review [deployment and recovery](/docs/deployment/) before running more than one worker.
