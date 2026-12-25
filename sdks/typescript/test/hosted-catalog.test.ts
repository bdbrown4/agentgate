import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogService } from '../../../demo/hosted/service.ts';

const origin = 'https://catalog.example';
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(origin + '/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify(body),
});
const init = { jsonrpc: '2.0', method: 'initialize', id: 1,
  params: { protocolVersion: '2025-11-25', clientInfo: { name: 'catalog', version: '1' }, capabilities: {} } };

test('a cached catalog URL survives a worker restart without session affinity', async () => {
  const first = createCatalogService(origin);
  const response = await first(post(init));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  const version = (await response.json()).result.protocolVersion;
  assert.equal(version, '2025-11-25');
  const second = createCatalogService(origin);
  const lookup = await second(post({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_product', arguments: { id: 'olive-oil' } } }, { 'mcp-protocol-version': version }));
  const oil = (await lookup.json()).result.structuredContent;
  assert.equal(oil.price, 12.99);
  assert.equal(oil.stock, 8);
  assert.equal(oil.image, undefined);
  const sse = await second(post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { accept: 'text/event-stream' }));
  assert.match(sse.headers.get('content-type')!, /^text\/event-stream/);
  assert.match(await sse.text(), /search_products/);
});

test('live catalog has its own discovery documents and no shop operations', async () => {
  const serve = createCatalogService(origin);
  const get = (path: string, headers: Record<string, string> = {}) => serve(new Request(origin + path, { headers }));
  assert.equal((await get('/health')).status, 200);
  for (const path of ['/console', '/api/status', '/api/products', '/api/orders', '/checkout', '/a2a',
      '/.well-known/agent-card.json', '/oauth/authorize', '/oauth/token']) {
    assert.equal((await get(path)).status, 404, path);
  }
  const browser = await get('/mcp', { accept: 'text/html' });
  assert.equal(browser.status, 303);
  assert.equal(browser.headers.get('location'), origin + '/#endpoint');
  const protocol = await get('/mcp', { accept: 'text/event-stream' });
  assert.equal(protocol.status, 405);
  assert.equal(protocol.headers.get('allow'), 'POST, OPTIONS');
  const preflight = await serve(new Request(origin + '/mcp', {
    method: 'OPTIONS', headers: { origin: 'https://bdbrown4.github.io', 'access-control-request-method': 'POST' },
  }));
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://bdbrown4.github.io');
  for (const field of ['mcp-method', 'mcp-name', 'mcp-protocol-version']) {
    assert.ok(preflight.headers.get('access-control-allow-headers')?.split(/, */).includes(field), field);
  }
  assert.equal((await get('/index.md')).headers.get('content-type')?.split(';')[0], 'text/markdown');
  assert.match(await (await get('/', { accept: 'text/markdown' })).text(), /https:\/\/catalog\.example\/mcp/);
  const html = await get('/');
  assert.match(html.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.match(await html.text(), /href="\/mcp"/);
  const inventory = await (await get('/.well-known/mcp-server-card.json')).json();
  assert.deepEqual(inventory.tools.map((tool: { name: string }) => tool.name).sort(),
    ['get_product', 'list_categories', 'search_products']);
});

test('lookup traffic is bounded per caller, including a body with no advertised length', async () => {
  const serve = createCatalogService(origin);
  assert.equal((await serve(post(['batch']))).status, 400);
  assert.equal((await serve(post('x'.repeat(16 * 1024)))).status, 413);
  const read = () => post({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
  const health = () => new Request(origin + '/health');
  assert.equal((await serve(health(), '192.0.2.1')).status, 200);
  for (let i = 0; i < 120; i++) assert.equal((await serve(read(), '192.0.2.1')).status, 200);
  assert.equal((await serve(read(), '192.0.2.1')).status, 429);
  assert.equal((await serve(health(), '192.0.2.1')).status, 200);
  assert.equal((await serve(read(), '192.0.2.2')).status, 200);
});
