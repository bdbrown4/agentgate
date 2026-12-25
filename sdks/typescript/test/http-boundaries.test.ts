import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import { publicDocumentHandler } from '../src/public-documents.ts';
import type { RateLimitOptions } from '../src/types.ts';

const site = { name: 'Local', url: 'https://fixture.example' };
const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ping', arguments: {} } });
const rpc = (size: number, headers: Record<string, string> = {}) => new Request(site.url + '/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(size === 1 ? call(1) : Array.from({ length: size }, (_, i) => call(i))),
});

function service(rateLimit?: RateLimitOptions) {
  let runs = 0;
  const gateway = createAgentGateway({ site, rateLimit, mcp: {
    tools: [{ name: 'ping', public: true, description: 'Test', inputSchema: { type: 'object' },
      handler: () => { runs++; return { content: [] }; } }],
  } });
  return { gateway, count: () => runs };
}

test('a legacy batch spends the complete allowance before any entry runs', async () => {
  for (const store of [undefined, new MemoryStore()]) {
    const { gateway, count } = service({ max: 5, store });
    const first = await gateway.handle(rpc(3));
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-ratelimit-remaining'), '2');
    assert.equal((await gateway.handle(rpc(1))).status, 200);
    assert.equal((await gateway.handle(rpc(2))).status, 429);
    assert.equal(count(), 4);
    const { gateway: unlimited, count: total } = service();
    assert.equal((await (await unlimited.handle(rpc(257))).json()).error.code, -32600);
    assert.equal(total(), 0);
  }
});

test('independent workers compete for one shared batch allowance', async () => {
  const settings = { store: new MemoryStore(), max: 3 };
  const a = service(settings), b = service(settings);
  const replies = await Promise.all([a.gateway.handle(rpc(2)), b.gateway.handle(rpc(2))]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 429]);
  assert.equal(a.count() + b.count(), 2);
});

test('stalled quota storage cannot stall the health endpoint or unbound callers', { timeout: 4000 }, async () => {
  const store = new MemoryStore();
  let attempts = 0;
  store.incr = () => { attempts++; return new Promise<number>(() => {}); };
  const { gateway } = service({ max: 1, store });
  for (let i = 0; i < 2; i++) assert.equal((await gateway.handle(new Request(site.url + '/health'))).status, 200);
  assert.equal(attempts, 0);
  assert.equal((await gateway.handle(rpc(1))).status, 200);
  assert.equal((await gateway.handle(rpc(1))).status, 429);
});

test('static keys and credentials verified by a hook pay per batch entry', async () => {
  const gateway = createAgentGateway({ site, rateLimit: { max: 2 }, auth: {
    keys: [{ name: 'reader', key: 'known', scopes: [] }],
    verify: async (key, request) => {
      assert.equal(request.bodyUsed, false);
      assert.ok(await request.clone().json());
      return key === 'checked' ? { id: 'hook', name: 'reader', scopes: [], anonymous: false } : undefined;
    },
  } });
  for (const key of ['known', 'checked']) {
    const headers = { authorization: 'Bearer ' + key };
    assert.equal((await gateway.handle(rpc(2, headers))).status, 200);
    assert.equal((await gateway.handle(rpc(1, headers))).status, 429);
  }
});

test('port, IPv6 spelling and mapped IPv4 share a bucket even through the public document handler', async () => {
  const { gateway } = service({ max: 1, trustProxy: true });
  const render = publicDocumentHandler(gateway, { documents: ['llms'], origins: [] });
  const read = (addr: string) => render(new Request(site.url + '/llms.txt',
    { headers: { 'x-forwarded-for': '198.51.100.1, ' + addr } }), { remoteAddress: '192.0.2.1' });
  assert.equal((await read('192.0.2.7:3000'))?.status, 200);
  assert.equal((await read('[::ffff:192.0.2.7]:3011'))?.status, 429);
  assert.equal((await gateway.handle(rpc(1), { remoteAddress: '::ffff:c000:207' })).status, 429);
  assert.equal((await read('[2001:db8::9]:8001'))?.status, 200);
  assert.equal((await read('2001:0db8:0000::9'))?.status, 429);
});

test('cached empty responses get independent CORS headers and all registered methods match', async () => {
  const origins = ['https://a.example', 'https://b.example'];
  const gateway = createAgentGateway({ site, cors: { origins } });
  const cached = new Response(null, { status: 204 });
  gateway.route('PATCH', '/draft/*', () => cached);
  assert.ok(gateway.matchesPath('/draft/one'));
  for (const origin of origins) {
    const res = await gateway.handle(new Request(site.url + '/draft/one', { method: 'PATCH', headers: { origin } }));
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
  }
  assert.equal(cached.headers.get('access-control-allow-origin'), null);
});
