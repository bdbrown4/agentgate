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

test('nextHandlers exposes GET/POST/OPTIONS/DELETE as Fetch handlers', async () => {
  const handlers = nextHandlers(gateway());
  const res = await handlers.GET(new Request('http://localhost/llms.txt'));
  assert.equal(res.status, 200);
  const options = await handlers.OPTIONS(new Request('http://localhost/mcp', { method: 'OPTIONS' }));
  assert.equal(options.status, 204);
});
