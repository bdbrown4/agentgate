# Fetch API

The gateway’s core request handler accepts a Fetch `Request` and resolves to a `Response`. If your framework already supplies those objects, you can delegate without converting a Node stream.

## Route only matching paths

Use this handler with the [quickstart](/docs/quickstart/) gateway. It returns a small host homepage for ordinary visits and forwards SDK paths unchanged.

```ts
import { gateway } from './agentgate.config.ts';

export async function handle(request: Request, remoteAddress?: string) {
  const { pathname } = new URL(request.url);
  if (gateway.matchesPath(pathname)) {
    return gateway.handle(request, { remoteAddress });
  }
  if (pathname === '/' && request.method === 'GET') {
    return new Response('Harbor Library');
  }
  return new Response('Page not found', { status: 404 });
}
```

Your application can replace the fallback with its own router. Pass a peer address only when your server provides a trusted value. The address helps the gateway apply anonymous rate limits. Review proxy handling in [permissions](/docs/permissions/) before trusting forwarded headers.

## Test without a listener

Save the handler above as `handle.ts` and this check as `check.ts`. Run `node --experimental-strip-types check.ts`. The URL supplies request metadata. No request leaves the process.

```ts
import assert from 'node:assert/strict';
import { handle } from './handle.ts';

const origin = 'http://127.0.0.1:3000';
const home = await handle(new Request(origin));
assert.equal(await home.text(), 'Harbor Library');

const guide = await handle(new Request(origin + '/agents', {
  headers: { Accept: 'text/markdown' },
}));
assert.match(guide.headers.get('Content-Type') ?? '', /^text\/markdown/);
assert.match(await guide.text(), /get_hours/);
```

A successful run exits silently. Try changing the request path to `/missing` and assert HTTP 404 to verify the host’s fallback.

## Preserve the response

Return the original `Response` whenever possible. Rebuilding every response with `Response.json` can lose negotiated Markdown, streaming messages, protocol headers or an intentionally empty body. When adding headers, preserve the status and stream and merge existing `Vary` and `Link` values.

## Check runtime capabilities

Fetch is the HTTP interface. The full gateway also imports Node facilities, including cryptography. Use a Node-capable runtime or verify your host’s compatibility before deploying. The [Markdown helpers](/docs/guides/) in `@bdbrown4/agentgate/markdown` use Web APIs alone and can be used separately at the edge.

For an application that already exposes a Node listener, [Node.js](/docs/node/) and [Express](/docs/express/) provide ready-made adapters.
