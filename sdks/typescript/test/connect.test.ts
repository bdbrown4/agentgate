import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { connectPlan, connectGateway } from '../src/connect/index.ts';
import type { AgentGateway } from '../src/gateway.ts';

const site = { name: 'Local bakery', url: 'https://bakery.example' };
const config = { version: 1, site };
const tools = { quote: { public: true } };
const mcp = { namespace: 'bakery', url: 'https://service.example/mcp', tools };
const client = { name: 'client', scopes: ['read'], keyEnv: 'AGENTGATE_READER' };
const env = { AGENTGATE_READER: 'r'.repeat(36), AGENTGATE_SERVICE: 's'.repeat(36) };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'connect-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return async (data: object | string, name = 'gateway.json') => {
    const path = join(dir, name);
    await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
    return path;
  };
}

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function post(gateway: AgentGateway, route: string, method: string, params: object, key?: string) {
  const headers = new Headers({ accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    cookie: 'caller=cookie', 'x-private': 'caller' });
  if (key) headers.set('authorization', 'Bearer ' + key);
  const res = await gateway.handle(new Request(site.url + route, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  return await res.json() as any;
}

test('Connect resolves the checked-in example offline and keeps service keys separate from caller keys', async () => {
  const path = fileURLToPath(new URL('../../../connect/examples/agentgate.json', import.meta.url));
  const plan = await connectPlan(path, {}, true);
  assert.equal(plan.port, 3000);
  assert.equal(plan.federation.mcp[0].namespace, 'bakery');
  await assert.rejects(connectPlan(path, {}), /AGENTGATE_READER_KEY/);
  await assert.rejects(connectPlan(path, { AGENTGATE_READER_KEY: 'x'.repeat(40), AGENTGATE_BAKERY_TOKEN: 'x'.repeat(40) }),
    /different credential/);
  const valid = await connectPlan(path, { AGENTGATE_READER_KEY: 'x'.repeat(40), AGENTGATE_BAKERY_TOKEN: 'y'.repeat(40) });
  assert.ok(!JSON.stringify(valid.federation).includes('y'.repeat(40)));
  assert.equal(valid.options.auth?.keys?.[0].key, 'x'.repeat(40));
});

test('Connect trusts the final proxy hop only after explicit opt-in', async t => {
  const write = await fixture(t);
  for (const trustProxy of [false, true]) {
    const plan = await connectPlan(await write({ ...config, mcp: [mcp], rateLimit: { trustProxy } }), {});
    assert.ok(plan.options.rateLimit);
    assert.equal(plan.options.rateLimit.trustProxy, trustProxy);
  }
});

test('Connect fails closed on typos, duplicate fields, inline secrets and unexpected destinations', async t => {
  const write = await fixture(t);
  const invalid = [
    { version: 0, site, mcp: [mcp] }, { ...config, extra: true, mcp: [mcp] }, config,
    { ...config, mcp: ['../server.json'] }, { ...config, mcp: ['C:\\agent.json'] },
    { ...config, mcp: [mcp, mcp] }, { ...config, site: { ...site, url: site.url + '/app' }, mcp: [mcp] },
    { ...config, rateLimit: { trustProxy: 'true' }, mcp: [mcp] },
    { ...config, rateLimit: { max: 0 }, mcp: [mcp] },
    { ...config, mcp: [mcp], clients: [client, client] },
    { ...config, mcp: [{ ...mcp, tools: { lookup: { scopes: ['read', 'write'] } } }],
      clients: [client, { name: 'writer', scopes: ['write'], keyEnv: 'AGENTGATE_WRITER' }] },
    { ...config, a2a: [{ namespace: 's', url: mcp.url, skills: ['lookup'], public: true, cardUrl: '//other.example' }] },
    ...['http://127.0.0.1:8001/mcp', 'http://localhost:8001/mcp', 'https://127.0.0.1/mcp', 'https://[::1]/mcp',
      'http://api.example/mcp', 'https://user:secret@api.example/mcp', 'https://api.example/mcp?key=a',
      'https://api.example/#hash', 'file:///data', 'https://10.1.1.1/mcp'].map(url => ({ ...config, mcp: [{ ...mcp, url }] })),
    ...[{ tools: {} }, { headers: { authorization: 'inline' } }, { tokenEnv: 'PATH' }, { allowLoopback: true },
      { protocolVersion: 'unknown' }, { namespace: 'a__b' }, { timeoutMs: -1 },
      ...[{}, { public: false }, { public: true, scopes: ['read'] }, { scopes: [] }, { scopes: ['*'] },
        { scopes: ['read'] }, { public: true, scopse: ['hidden'] }, { public: true, annotations: { readOnlyHint: 'yes' } }]
        .map(policy => ({ tools: { lookup: policy } })),
    ].map(value => ({ ...config, mcp: [{ ...mcp, ...value }] })),
    JSON.stringify({ ...config, mcp: [mcp] }).replace('"public":true', '"publ\\u0069c":false,"public":true'),
  ];
  for (const bad of invalid) await assert.rejects(connectPlan(await write(bad), {}, true), 'invalid config must be rejected');
});

test('Connect checks an A2A card before serving, selects one skill and sends only host credentials', async t => {
  const write = await fixture(t);
  const seen: string[] = [];
  const url = await listen(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + env.AGENTGATE_SERVICE);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-private'], undefined);
    seen.push(req.url!);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/card') {
      res.end(JSON.stringify({ skills: [{ id: 'plan', name: 'Pickup', description: 'Pickup options' }] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.method, 'message/send');
    assert.equal(body.params.message.metadata?.['agentgate.skill'], undefined);
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id,
      result: { kind: 'message', role: 'agent', messageId: 'reply', parts: [{ kind: 'text', text: 'Friday' }] } }));
  });
  const agent = { namespace: 'local', url: url + '/a2a', cardUrl: '/card', tokenEnv: 'AGENTGATE_SERVICE',
    allowLoopback: true, skills: ['plan'], scopes: ['read'] };
  const path = await write({ ...config, clients: [client], a2a: [agent] });
  const plan = await connectPlan(path, env);
  assert.deepEqual(seen, []);
  const gateway = await connectGateway(plan);
  assert.deepEqual(seen, ['/card']);
  const home = await gateway.handle(new Request(site.url));
  assert.doesNotMatch(await home.text(), /webmcp\.js|local__plan|href="\/mcp"/);
  assert.equal((await gateway.handle(new Request(site.url + '/mcp'))).status, 404);
  const params = { message: { kind: 'message', role: 'user', messageId: 'q', parts: [{ kind: 'text', text: 'when?' }],
    metadata: { 'agentgate.skill': 'local__plan' } } };
  assert.ok((await post(gateway, '/a2a', 'message/send', params)).error);
  assert.deepEqual(seen, ['/card']);
  const reply = await post(gateway, '/a2a', 'message/send', params, env.AGENTGATE_READER);
  assert.equal(reply.result.parts[0].text, 'Friday');
  assert.deepEqual(seen, ['/card', '/a2a']);
});

const api = {
  openapi: '3.1.0', servers: [{ url: 'https://unused.example/' }],
  paths: {
    '/items/{id}': { get: { operationId: 'item', parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'option', in: 'query', schema: { type: 'string' } },
    ] } },
    '/quote': { post: { operationId: 'quote', requestBody: { required: true, content: { 'application/json': {
      schema: { type: 'object', required: ['quantity'], properties: { quantity: { type: 'integer', minimum: 1 } } },
    } } } } },
    '/other': { delete: { operationId: 'unselected' } },
  },
};

test('Connect allowlists existing API operations, enforces scopes and bounds upstream responses', async t => {
  const write = await fixture(t);
  const requests: string[] = [];
  const url = await listen(t, async (req, res) => {
    requests.push(req.url!);
    assert.equal(req.headers.authorization, 'Bearer ' + env.AGENTGATE_SERVICE);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-private'], undefined);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/items/redirect') { res.writeHead(302, { location: '/api/private' }).end(); return; }
    if (req.url === '/api/items/huge') { res.end(JSON.stringify({ x: 'a'.repeat(1024 * 1024) })); return; }
    if (req.url === '/api/items/error') { res.writeHead(500).end('private failure'); return; }
    if (req.url === '/api/items/bad') { res.end('{"private":1,"private":2}'); return; }
    if (req.url === '/api/quote') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['content-type'], 'application/json');
      let body = '';
      for await (const chunk of req) body += chunk;
      res.end(JSON.stringify({ totalCents: 1000 * JSON.parse(body).quantity }));
      return;
    }
    res.end(JSON.stringify({ item: 'loaf' }));
  });
  await write(api, 'openapi.json');
  const source = { namespace: 'shop', document: 'openapi.json', url: url + '/api', allowLoopback: true,
    tokenEnv: 'AGENTGATE_SERVICE', operations: { item: { public: true }, quote: { scopes: ['read'] } } };
  const gateway = await connectGateway(await connectPlan(await write({ ...config, clients: [client], openapi: [source] }), env));
  assert.deepEqual(requests, []);
  const call = (name: string, args: object, key?: string) =>
    post(gateway, '/mcp', 'tools/call', { name: 'shop__' + name, arguments: args }, key);
  assert.ok((await call('quote', { body: { quantity: 2 } })).error);
  assert.ok((await call('unselected', {}, env.AGENTGATE_READER)).error);
  for (const args of [{ id: '../' }, { id: 'a/b' }, { id: 'x%2fy' }, { id: '' }, { id: 'a', body: {} }]) {
    const reply = await call('item', args);
    assert.ok(reply.error || reply.result.isError);
  }
  assert.deepEqual(requests, []);
  const item = await call('item', { id: 'a1', option: 'a & b' });
  assert.deepEqual(item.result.structuredContent, { item: 'loaf' });
  const quote = await call('quote', { body: { quantity: 2 } }, env.AGENTGATE_READER);
  assert.deepEqual(quote.result.structuredContent, { totalCents: 2000 });
  assert.deepEqual(requests, ['/api/items/a1?option=a+%26+b', '/api/quote']);
  for (const id of ['redirect', 'huge', 'bad', 'error']) {
    const reply = await call('item', { id });
    assert.equal(reply.result.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /private|127\.0\.0\.1/);
  }
  assert.equal(requests.length, 6);
});

test('Connect checks the final OpenAPI route against scoped and unselected operations', async t => {
  const write = await fixture(t);
  const requests: string[] = [];
  const url = await listen(t, (req, res) => {
    requests.push(req.url!);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await write({ ...api, paths: { ...api.paths,
    '/items/stock': { get: { operationId: 'stock' } },
    '/items/summary/': { get: {} },
    '/{group}/report': { get: { operationId: 'report' } },
    '/items/reserve': { post: { operationId: 'reserve' } },
  } }, 'openapi.json');
  const source = { namespace: 'shop', document: 'openapi.json', url: url + '/api', allowLoopback: true,
    tokenEnv: 'AGENTGATE_SERVICE', operations: { item: { public: true }, stock: { scopes: ['read'] } } };
  const gateway = await connectGateway(await connectPlan(await write({ ...config, clients: [client], openapi: [source] }), env));
  const call = (name: string, args: object, key?: string) =>
    post(gateway, '/mcp', 'tools/call', { name: 'shop__' + name, arguments: args }, key);
  assert.ok((await call('stock', {})).error);
  for (const id of ['stock', 'Stock', 'summary', 'report']) {
    assert.equal((await call('item', { id, option: 'preview' })).result.isError, true, id);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual((await call('item', { id: 'reserve' })).result.structuredContent, { ok: true });
  assert.deepEqual((await call('stock', {}, env.AGENTGATE_READER)).result.structuredContent, { ok: true });
  assert.deepEqual(requests, ['/api/items/reserve', '/api/items/stock']);
});

test('Connect rejects missing, ambiguous or unsupported API contracts offline', async t => {
  const write = await fixture(t);
  const source = { namespace: 'shop', document: 'api.json', url: 'https://service.example',
    operations: { item: { public: true } } };
  const path = await write({ ...config, openapi: [source] });
  const get = { operationId: 'item' };
  const tags = { type: 'array', items: { type: 'string' } };
  for (const paths of [
    {}, { '/a': { delete: get } }, { '/a': { get }, '/b': { get } }, { '/a/{x}': { get } },
    { '/b/../a': { get } }, { '/a': { get: { ...get, parameters: [{ in: 'header', name: 'X-Secret' }] } } },
    { '/a': { get: { ...get, requestBody: {} } } },
    ...[
      { style: 'deepObject', schema: { type: 'object' } }, { schema: { type: 'object' } },
      { style: 'form', explode: false, schema: tags }, { style: 'pipeDelimited', schema: tags },
      { schema: { type: 'array', items: { type: 'object' } } }, { allowReserved: true }, { content: {} },
    ].map(p => ({ '/a': { get: { ...get, parameters: [{ name: 'filter', in: 'query', ...p }] } } })),
  ]) {
    await write({ openapi: '3.1.0', paths }, 'api.json');
    await assert.rejects(connectPlan(path, {}, true));
  }
});
