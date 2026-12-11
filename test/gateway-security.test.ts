import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { AuditEvent } from '../src/types.ts';

function make(opts: { events?: AuditEvent[]; rateLimit?: { windowMs: number; max: number } } = {}) {
  return createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
    auth: { required: true, keys: [{ key: 'sk_test_123', name: 'acme', scopes: ['orders:read'] }] },
    rateLimit: opts.rateLimit ?? { windowMs: 60_000, max: 100 },
    onEvent: (e) => opts.events?.push(e),
    mcp: {
      tools: [
        {
          name: 'list_orders', description: 'List orders', inputSchema: { type: 'object' }, scopes: ['orders:read'],
          handler: async () => ({ content: [{ type: 'text', text: 'order-1' }] }),
        },
        {
          name: 'place_order', description: 'Place an order', inputSchema: { type: 'object' }, scopes: ['orders:write'],
          handler: async () => ({ content: [{ type: 'text', text: 'placed' }] }),
        },
      ],
    },
    a2a: { onMessage: async () => ({ kind: 'message', messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'done' }] }) },
  });
}

const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } };
const rpc = (gateway: ReturnType<typeof make>, body: unknown, headers: Record<string, string> = {}) =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }));
const bearer = { authorization: 'Bearer sk_test_123' };

test('MCP requires a key when auth.required is set', async () => {
  const res = await rpc(make(), init);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /Bearer/);
});

test('a valid bearer key is accepted', async () => {
  const res = await rpc(make(), init, bearer);
  assert.equal(res.status, 200);
});

test('x-api-key is accepted too', async () => {
  const res = await rpc(make(), init, { 'x-api-key': 'sk_test_123' });
  assert.equal(res.status, 200);
});

test('discovery stays public even when auth is required', async () => {
  const res = await make().handle(new Request('http://localhost/llms.txt'));
  assert.equal(res.status, 200);
});

test('a tool runs when the key has its scope', async () => {
  const body = await (await rpc(make(), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_orders', arguments: {} } }, bearer)).json();
  assert.equal(body.result.content[0].text, 'order-1');
  assert.notEqual(body.result.isError, true);
});

test('a tool is refused when the key lacks its scope', async () => {
  const body = await (await rpc(make(), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'place_order', arguments: {} } }, bearer)).json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /orders:write/);
});

test('rate limiting returns 429 with Retry-After', async () => {
  const gateway = make({ rateLimit: { windowMs: 60_000, max: 2 } });
  assert.equal((await rpc(gateway, init, bearer)).status, 200);
  assert.equal((await rpc(gateway, init, bearer)).status, 200);
  const res = await rpc(gateway, init, bearer);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.equal(res.headers.get('x-ratelimit-remaining'), '0');
});

test('audit events record the tool call and never leak the key', async () => {
  const events: AuditEvent[] = [];
  await rpc(make({ events }), { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_orders', arguments: {} } }, bearer);
  const toolEvent = events.find((e) => e.type === 'tool_call');
  assert.ok(toolEvent, 'a tool_call event was emitted');
  assert.equal(toolEvent!.tool, 'list_orders');
  assert.equal(toolEvent!.agent, 'acme');
  assert.ok(!JSON.stringify(events).includes('sk_test_123'), 'the key never appears in audit events');
});

test('OPTIONS preflight answers, but cross-origin is off by default', async () => {
  const res = await make().handle(new Request('http://localhost/mcp', { method: 'OPTIONS' }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/);
  assert.match(res.headers.get('access-control-allow-headers') ?? '', /mcp-protocol-version/);
});

test('CORS: "*" on request, or the matching origin echoed with Vary', async () => {
  const any = createAgentGateway({
    site: { name: 'S', url: 'https://s.example' },
    cors: { origins: ['*'] },
  });
  const open = await any.handle(new Request('http://localhost/llms.txt', { headers: { origin: 'https://evil.example' } }));
  assert.equal(open.headers.get('access-control-allow-origin'), '*');

  const listed = createAgentGateway({
    site: { name: 'S', url: 'https://s.example' },
    cors: { origins: ['https://a.example', 'https://b.example'] },
  });
  const fromB = await listed.handle(new Request('http://localhost/llms.txt', { headers: { origin: 'https://b.example' } }));
  assert.equal(fromB.headers.get('access-control-allow-origin'), 'https://b.example');
  assert.match(fromB.headers.get('vary') ?? '', /Origin/i);
  const fromC = await listed.handle(new Request('http://localhost/llms.txt', { headers: { origin: 'https://c.example' } }));
  assert.equal(fromC.headers.get('access-control-allow-origin'), null);
});

test('a made-up bearer token does not buy a fresh rate-limit bucket', async () => {
  const gateway = make({ rateLimit: { windowMs: 60_000, max: 2 } });
  // Same client, a different junk token each time: none is accepted, so all share
  // one address bucket - after max requests the next junk token gets 429, not 401.
  assert.equal((await rpc(gateway, init, { authorization: 'Bearer junk-0' })).status, 401);
  assert.equal((await rpc(gateway, init, { authorization: 'Bearer junk-1' })).status, 401);
  assert.equal((await rpc(gateway, init, { authorization: 'Bearer junk-2' })).status, 429);
});

test('trustProxy uses the rightmost forwarded address, not the client-supplied leftmost', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Proxy Co', url: 'https://proxy.example' },
    rateLimit: { windowMs: 60_000, max: 1, trustProxy: true },
    a2a: { onMessage: async () => ({ kind: 'message', messageId: 'm', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }) },
  });
  const call = (xff: string) => gateway.handle(new Request('https://proxy.example/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } }),
  }));
  // One real client behind the proxy: rotating the leftmost entry must not reset the bucket.
  assert.equal((await call('1.1.1.1, 203.0.113.7')).status, 200);
  assert.equal((await call('2.2.2.2, 203.0.113.7')).status, 429);
  // A different real client gets its own bucket.
  assert.equal((await call('1.1.1.1, 203.0.113.8')).status, 200);
});
