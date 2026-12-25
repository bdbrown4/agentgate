import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AgentGateway, createAgentGateway } from '../src/gateway.ts';
import { expressMiddleware } from '../src/adapters/express.ts';
import { nodeHandler } from '../src/adapters/node.ts';
import { nextHandlers } from '../src/adapters/next.ts';

const gateway = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  a2a: { onMessage: async (m) => ({ kind: 'message', messageId: 'r', role: 'agent', parts: [{ kind: 'text', text: `got ${m.parts[0]?.text}` }] }) },
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('the Express-style middleware serves the gateway over real HTTP', async () => {
  const middleware = expressMiddleware(gateway());
  const app = await serve((req, res) => void middleware(req, res));
  try {
    const res = await fetch(`${app.url}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, name: 'Mentor Kitchen Supply' });
  } finally {
    await app.close();
  }
});

test('a trusted Node proxy supplies the public MCP destination and scheme', async () => {
  const app = await serve(nodeHandler(gateway(), { trustProxy: true }));
  try {
    const res = await fetch(app.url + '/mcp', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://kitchen.example',
        'x-forwarded-host': 'kitchen.example',
        'x-forwarded-proto': 'https',
        'access-control-request-method': 'POST',
      },
    });
    assert.equal(res.status, 204);
  } finally {
    await app.close();
  }
});

test('the node handler round-trips a JSON-RPC body', async () => {
  const handler = nodeHandler(gateway());
  const app = await serve(handler);
  try {
    const res = await fetch(`${app.url}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'ping' }] } } }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.parts[0].text, 'got ping');
  } finally {
    await app.close();
  }
});

test('the Express middleware calls next() for paths the gateway does not own', async () => {
  const middleware = expressMiddleware(gateway());
  const app = await serve((req, res) => {
    void middleware(req, res, () => {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain');
      res.end('host app route');
    });
  });
  try {
    const host = await fetch(`${app.url}/not-a-gateway-path`);
    assert.equal(host.status, 200);
    assert.equal(await host.text(), 'host app route');

    const gw = await fetch(`${app.url}/health`);
    assert.equal(gw.status, 200);
    assert.deepEqual(await gw.json(), { ok: true, name: 'Mentor Kitchen Supply' });

    // A gateway path with a query string still belongs to the gateway.
    const query = await fetch(`${app.url}/llms.txt?utm=1`);
    assert.equal(query.status, 200);
    assert.match(await query.text(), /Mentor Kitchen Supply/);
  } finally {
    await app.close();
  }
});

test('the node handler streams an SSE body', async () => {
  const gatewayWithStream = () => createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
    a2a: {
      onMessage: async (m) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { kind: 'message', messageId: 'r', role: 'agent', parts: [{ kind: 'text', text: `got ${m.parts[0]?.text}` }] };
      },
    },
  });
  const app = await serve(nodeHandler(gatewayWithStream()));
  try {
    const res = await fetch(`${app.url}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/stream', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'ping' }] } } }),
    });
    assert.equal(res.status, 200);
    // The first bytes arrive before the handler finishes -> it streams.
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel();
  } finally {
    await app.close();
  }
});

test('nextHandlers exposes GET/POST/OPTIONS/DELETE as Fetch handlers', async () => {
  const handlers = nextHandlers(gateway());
  const res = await handlers.GET(new Request('http://localhost/llms.txt'));
  assert.equal(res.status, 200);
  const options = await handlers.OPTIONS(new Request('http://localhost/mcp', { method: 'OPTIONS' }));
  assert.equal(options.status, 204);
});

test('explicit and automatic Next HEAD keep document headers and count once each', async () => {
  const methods: string[] = [];
  const gateway = createAgentGateway({
    site: { name: 'Shop', url: 'https://shop.example' }, basePath: '/gateway',
    guides: { agents: true, agentsMarkdown: true, tokens: true },
    onEvent: event => { if (event.type === 'request' && event.method) methods.push(event.method); },
  });
  const handlers = nextHandlers(gateway);
  for (const path of [
    '/llms.txt', '/agents', '/agents.md', '/.well-known/ai-catalog.json', '/mcp/server-card',
    '/.well-known/mcp/server-card.json', '/.well-known/mcp-server-card.json', '/.well-known/agent-card.json',
    '/.well-known/agent.json', '/webmcp.js',
  ]) {
    const url = 'https://shop.example/gateway' + path;
    const headers = { accept: 'text/markdown', 'a2a-version': '1.0' };
    methods.length = 0;
    const get = await handlers.GET(new Request(url, { headers }));
    assert.equal(get.status, 200, path);
    assert.ok((await get.text()).length, path);
    // Next's automatic HEAD uses the GET function with an unchanged HEAD request.
    for (const handler of [handlers.HEAD, handlers.GET]) {
      const head = await handler(new Request(url, { method: 'HEAD', headers }));
      assert.equal(head.status, 200, path);
      assert.equal(head.body, null, path);
      for (const key of ['content-type', 'cache-control', 'vary', 'x-markdown-tokens', 'link']) {
        assert.equal(head.headers.get(key), get.headers.get(key), path + ' ' + key);
      }
    }
    assert.deepEqual(methods, ['GET', 'HEAD', 'HEAD']);
    assert.equal(gateway.isDocument('/gateway' + path), true);
    assert.equal(gateway.isDocument(path), false);
  }
});

test('HEAD keeps private card policies, errors and rate limiting, and never replays arbitrary GET handlers', async () => {
  const site = { name: 'Shop', url: 'https://shop.example' };
  const head = (path: string, headers?: HeadersInit) => new Request(site.url + path, { method: 'HEAD', headers });
  const gw = createAgentGateway({ site, auth: { keys: [{ key: 'fixture', scopes: [] }] } });
  const denied = await gw.handle(head('/.well-known/mcp-server-card.json', { 'x-api-key': 'invalid-fixture' }));
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('cache-control'), 'private, no-store');
  assert.equal(denied.body, null);
  let calls = 0;
  gw.route('GET', '/custom', () => { calls++; return new Response('host'); });
  const miss = await gw.handle(head('/custom'));
  assert.equal(miss.status, 404);
  assert.equal(miss.body, null);
  assert.equal(calls, 0);
  assert.equal(gw.isDocument('/mcp'), false);
  const shadow = new AgentGateway({ site });
  shadow.route('GET', '/docs/*', () => new Response('host'));
  shadow.document('/docs/index', () => new Response('guide'));
  assert.equal(shadow.isDocument('/docs/index'), false);
  const limited = createAgentGateway({ site, rateLimit: { max: 1 } });
  assert.equal((await limited.handle(head('/llms.txt'))).status, 200);
  const second = await limited.handle(head('/llms.txt'));
  assert.equal(second.status, 429);
  assert.equal(second.body, null);
});

test('an oversized body gets a 413 response, not a dropped socket', async () => {
  const handler = nodeHandler(gateway());
  const app = await serve(handler);
  try {
    const res = await fetch(`${app.url}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(2 * 1024 * 1024),
    });
    assert.equal(res.status, 413);
    await res.text();
  } finally {
    await app.close();
  }
});

test('proxy headers cannot rewrite the request URL unless the host trusts them', async () => {
  const g = gateway();
  g.route('GET', '/echo-origin', (req) => Response.json({ origin: new URL(req.url).origin }));
  const untrusted = await serve(nodeHandler(g));
  const trusted = await serve(nodeHandler(g, { trustProxy: true }));
  const spoof = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' };
  try {
    const plain = await fetch(`${untrusted.url}/echo-origin`, { headers: spoof });
    assert.deepEqual(await plain.json(), { origin: untrusted.url });
    const trusting = await fetch(`${trusted.url}/echo-origin`, { headers: spoof });
    assert.deepEqual(await trusting.json(), { origin: 'https://evil.example' });
  } finally {
    await untrusted.close();
    await trusted.close();
  }
});

test('immutable redirects accept discovery headers and Node and Express preserve each cookie', async () => {
  const gw = createAgentGateway({site:{name:'Kitchen',url:'https://kitchen.example'},rateLimit:{max:15}});
  gw.route('GET','/login',() => Response.redirect('https://kitchen.example/continue'));
  gw.route('GET','/cookies',() => new Response(null,{headers:[
    ['vary','Authorization'],
    ['set-cookie','session=one; HttpOnly; Path=/'],
    ['set-cookie','device=two; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Path=/'],
  ]}));
  for (const handler of [nodeHandler(gw),expressMiddleware(gw)]) {
    const app = await serve((req,res) => {
      res.setHeader('set-cookie','earlier=one');
      res.setHeader('vary','Accept-Encoding');
      void handler(req,res);
    });
    try {
      const redirect = await fetch(app.url+'/login',{redirect:'manual'});
      assert.equal(redirect.status,302);
      assert.equal(redirect.headers.get('location'),'https://kitchen.example/continue');
      assert.equal(redirect.headers.get('x-ratelimit-limit'),'15');
      const response = await fetch(app.url+'/cookies');
      assert.equal(response.headers.get('vary'),'Accept-Encoding, Authorization');
      assert.deepEqual(response.headers.getSetCookie(),[
        'earlier=one','session=one; HttpOnly; Path=/','device=two; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Path=/',
      ]);
    } finally {
      await app.close();
    }
  }
});

test('a stream failure after headers closes only that response', async () => {
  const gw = gateway();
  gw.route('GET', '/partial', () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      setTimeout(() => controller.error(new Error('upstream failure')), 20);
    },
  })));
  const app = await serve(nodeHandler(gw));
  try {
    await assert.rejects(async () => (await fetch(app.url+'/partial')).text());
    assert.equal((await fetch(app.url+'/health')).status, 200);
  } finally {
    await app.close();
  }
});
