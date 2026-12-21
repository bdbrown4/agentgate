import test from 'node:test';
import assert from 'node:assert/strict';
import { createUcpGateway, UCP_VERSION, ucpCatalogPlatform, type UcpCatalog } from '../src/ucp/index.ts';
import { createAgentCounter } from '../src/traffic.ts';

const site = 'https://merchant.example';
const client = 'https://buyer.example/.well-known/ucp';
const product = { id: 'salt', title: 'Sea salt', variants: [{ id: 'box', title: 'Box', amount: 600, currency: 'USD', available: true }] };
const catalog: UcpCatalog = () => [product];
const platforms = { [client]: ucpCatalogPlatform() };
function shop(read = catalog) { return createUcpGateway({ site, catalog: read, platforms }); }
const headers = {
  'ucp-agent': 'profile="' + client + '"', 'request-id': crypto.randomUUID(), 'content-type': 'application/json',
  'accept': 'application/json, text/event-stream',
};
const query = { query: 'salt' };
function post(path = 'catalog/search', value: unknown = query, extra: Record<string, string> = {}) {
  return new Request(site + '/ucp/' + path, { method: 'POST', headers: { ...headers, ...extra },
    body: typeof value === 'string' ? value : JSON.stringify(value) });
}
const rpc = (method: string, params: unknown = {}) => post('mcp', { jsonrpc: '2.0', id: 1, method, params });
const call = (name: string, body: unknown, url = client) => rpc('tools/call', {
  name, arguments: { meta: { 'ucp-agent': { profile: url } }, catalog: body },
});

test('UCP profile advertises only implemented bindings and capabilities at the origin', async () => {
  const gateway = shop();
  const path = site + '/.well-known/ucp';
  const response = await gateway.handle(new Request(path));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control')!, /public, max-age=300/);
  const { ucp } = await response.json();
  assert.equal(ucp.version, UCP_VERSION);
  assert.deepEqual(ucp.services['dev.ucp.shopping'].map((s: any) => s.endpoint), [site + '/ucp', site + '/ucp/mcp']);
  assert.deepEqual(Object.keys(ucp.capabilities), ['dev.ucp.shopping.catalog.search', 'dev.ucp.shopping.catalog.lookup']);
  assert.deepEqual(ucp.payment_handlers, {});
  assert.equal(await (await gateway.handle(new Request(path, { method: 'HEAD' }))).text(), '');
  assert.equal((await gateway.handle(new Request(path, { method: 'POST' }))).status, 405);
  for (const url of ['/ucp/carts', '/ucp/checkout-sessions', '/ucp/orders/1', '/mcp', '/ucp/agents']) {
    assert.equal((await gateway.handle(new Request(site + url))).status, 404);
  }
});

test('all three catalog operations return the same negotiated data over REST and MCP', async () => {
  const gateway = shop();
  const init = await gateway.handle(rpc('initialize', { protocolVersion: '2025-11-25',
    capabilities: {}, clientInfo: { name: 'shop', version: '1' } }));
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-session-id'), null);
  const methods = (await (await gateway.handle(rpc('tools/list'))).json()).result.tools;
  assert.deepEqual(methods.map((t: any) => t.name).sort(), ['get_product', 'lookup_catalog', 'search_catalog']);
  assert.ok(methods.every((t: any) => t.annotations.readOnlyHint));
  for (const [path, tool, args] of [
    ['search', 'search_catalog', query], ['lookup', 'lookup_catalog', { ids: ['box'] }], ['product', 'get_product', { id: 'salt' }],
  ] as const) {
    const response = await gateway.handle(post('catalog/' + path, args));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control')!, /no-store/);
    const data = await response.json();
    assert.equal(data.ucp.status, 'success');
    assert.equal(data.ucp.version, UCP_VERSION);
    assert.match(JSON.stringify(data), /Sea salt/);
    const reply = await (await gateway.handle(call(tool, args))).json();
    assert.deepEqual(reply.result?.structuredContent, data, JSON.stringify(reply));
    assert.deepEqual(JSON.parse(reply.result.content[0].text), data);
  }
  const missing = await gateway.handle(post('catalog/product', { id: 'none' }));
  assert.equal(missing.status, 200);
  assert.equal((await missing.json()).ucp.status, 'error');
});

test('UCP rejects unpinned platforms, mismatched revisions or capabilities before catalog access', async () => {
  const read = () => { throw new Error('should never run'); };
  const gateway = shop(read);
  assert.equal((await gateway.handle(post(undefined, query, { 'ucp-agent': 'profile="https://other.example/.well-known/ucp"' }))).status, 403);
  const result = await (await gateway.handle(call('search_catalog', query, 'https://other.example/.well-known/ucp'))).json();
  assert.equal(result.error.code, -32602);
  for (const revision of [true, false]) {
    const snapshot = structuredClone(platforms);
    if (revision) snapshot[client].ucp.version = '2000-01-01';
    else snapshot[client].ucp.capabilities = {};
    const scoped = createUcpGateway({ site, platforms: snapshot, catalog: read });
    snapshot[client] = ucpCatalogPlatform();
    const response = await scoped.handle(post());
    assert.equal(response.status, 400);
    assert.equal((await response.json()).messages[0].code, revision ? 'version_unsupported' : 'capabilities_incompatible');
  }
  assert.throws(() => createUcpGateway({ site: 'http://shop.example', platforms, catalog }));
  assert.throws(() => createUcpGateway({ site, platforms: {}, catalog }));
  assert.throws(() => createUcpGateway({ site, platforms }));
  assert.throws(() => createUcpGateway({ site, platforms: { [client + '?token=test']: ucpCatalogPlatform() }, catalog }));
});

test('UCP rejects malformed, cross-origin and oversized requests without a catalog read', async () => {
  let reads = 0;
  const gateway = shop(() => { reads++; return []; });
  for (const [request, status] of [
    [post(undefined, query, { origin: 'null' }), 403],
    [post('mcp', {}, { host: 'other.example' }), 403],
    [post(undefined, query, { 'ucp-agent': '' }), 400],
    [post(undefined, query, { 'request-id': 'bad' }), 400],
    [post(undefined, query, { 'content-type': 'text/plain' }), 415],
    [post('catalog/search', {}), 400], [post('catalog/search', '{'), 400],
    [post('mcp', '{'), 400], [post('mcp', []), 400],
    [post('catalog/search', 'x'.repeat(262145)), 413], [post('mcp', 'x'.repeat(262145)), 413],
  ] as const) assert.equal((await gateway.handle(request)).status, status);
  assert.equal(reads, 0);
  const broken = shop(() => { throw new Error('secret'); });
  const response = await broken.handle(post());
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /secret/);
});

test('negotiation checks namespace authority and HTTPS metadata without fetching platform URLs', async () => {
  let reads = 0;
  for (const field of ['schema', 'spec']) {
    const snapshot = structuredClone(platforms);
    const { services, capabilities } = snapshot[client].ucp;
    const entries = field === 'schema' ? services['dev.ucp.shopping'] : capabilities['dev.ucp.shopping.catalog.search'];
    Object.assign(entries[0], { [field]: field === 'schema' ? 'https://example.org/schema' : 'https://user@ucp.dev/doc' });
    const gateway = createUcpGateway({ site, platforms: snapshot, catalog: () => { reads++; return []; } });
    assert.equal((await (await gateway.handle(post())).json()).messages[0].code, 'capabilities_incompatible');
  }
  assert.equal(reads, 0);
  assert.throws(() => createUcpGateway({ site, platforms: { 'http://localhost/.well-known/ucp': platforms[client] }, catalog }));
});

test('MCP rejects contradictory platform and replay metadata even when both platforms are pinned', async () => {
  let reads = 0;
  const peer = 'https://peer.example/.well-known/ucp';
  const gateway = createUcpGateway({ site, platforms: { ...platforms, [peer]: platforms[client] },
    catalog: () => { reads++; return []; } });
  const mismatch = call('search_catalog', query);
  mismatch.headers.set('Idempotency-Key', crypto.randomUUID());
  for (const request of [mismatch, call('search_catalog', query, peer)]) {
    assert.equal((await (await gateway.handle(request)).json()).error.code, -32602);
  }
  const envelope = await call('search_catalog', query).json();
  delete envelope.id;
  assert.equal((await gateway.handle(post('mcp', envelope))).status, 400);
  assert.equal(reads, 0);
  const noHeader = call('search_catalog', query);
  noHeader.headers.delete('ucp-agent');
  assert.ok((await (await gateway.handle(noHeader)).json()).result.structuredContent);
  assert.equal(reads, 1);
});

test('REST and MCP refuse ambiguous wire input before catalog dispatch', async () => {
  let reads = 0;
  const gateway = shop(() => { reads++; return []; });
  for (const path of ['catalog/search', 'mcp']) {
    for (const [body, extra, status] of [
      ['{"query":"salt","\\u0071uery" : "pepper"}', {}, 400],
      ['{"a":1e400}', {}, 400],
      [JSON.stringify({ a: Array.from({ length: 49 }).reduce<unknown>(a => [a], 0) }), {}, 400],
      [query, { 'content-length': '1' }, 400],
      [query, { 'content-length': '20, 20' }, 400],
      [query, { 'content-type': 'application/json; charset=utf-16' }, 415],
      [query, { 'content-encoding': 'gzip' }, 415],
      [query, { authorization: 'Bearer fixture', 'x-api-key': 'fixture' }, 400],
    ] as const) assert.equal((await gateway.handle(post(path, body, extra))).status, status);
  }
  assert.equal(reads, 0);
  assert.equal((await gateway.handle(post(undefined, { query: 'salt "and" \\ spices' },
    { 'content-type': 'application/json; charset="utf-8"' }))).status, 200);
  assert.equal(reads, 1);
});

test('a stalled reader observes deadlines and cancellation, and REST checks the profile before reading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gateway = shop(() => { throw new Error('Unexpected catalog read'); });
  let cancels = 0;
  function waiting(signal?: AbortSignal) {
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers, duplex: 'half', signal,
      body: new ReadableStream({ cancel() { cancels++; } }) };
    return new Request(site + '/ucp/catalog/search', init);
  }
  const other = waiting();
  other.headers.set('ucp-agent', 'profile="https://unknown.example/.well-known/ucp"');
  assert.equal((await gateway.handle(other)).status, 403);
  assert.equal(other.bodyUsed, false);
  const abort = new AbortController();
  const first = gateway.handle(waiting(abort.signal));
  abort.abort();
  assert.equal((await first).status, 400);
  const second = gateway.handle(waiting());
  t.mock.timers.tick(10_000);
  assert.equal((await second).status, 408);
  assert.equal(cancels, 2);
});

test('aggregate counts have fixed UCP labels and exclude client, query and resource identifiers', () => {
  const counter = createAgentCounter();
  for (const req of [new Request(site + '/.well-known/ucp'), post(), post('catalog/lookup'), post('catalog/product'),
    post('mcp'), post('carts/secret')]) counter.record(req, 200);
  const rows = counter.snapshot();
  assert.deepEqual(rows.map(r => r.surface).sort(), ['ucp-lookup', 'ucp-mcp', 'ucp-product', 'ucp-profile', 'ucp-search']);
  assert.doesNotMatch(JSON.stringify(rows), /buyer|salt|secret/);
});
