import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createAgentGateway } from '../src/gateway.ts';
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
