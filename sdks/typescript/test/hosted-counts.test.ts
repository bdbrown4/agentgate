import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as drain } from 'node:timers/promises';
import { createCatalogService } from '../../../demo/hosted/service.ts';

const origin = 'https://catalog.example';
const endpoint = origin + '/mcp';
const product = { name: 'get_product', arguments: { id: 'olive-oil' } };
const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'demo', version: '1' } };
const version = '2026-07-28';
const meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} };

function post(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new Request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'private-request-id', method, params }),
  });
}

for (const modern of [false, true]) for (const accept of ['application/json', 'text/event-stream']) {
  test(`counts only fixed events for ${modern ? 'modern' : 'legacy'} ${accept} and preserves replies`, async () => {
    const calls: unknown[][] = [];
    const serve = createCatalogService(origin, (...args) => { calls.push(args); });
    const baseline = createCatalogService(origin);
    const operations: [string, Record<string, unknown>][] = [
      modern ? ['server/discover', {}] : ['initialize', init],
      ['tools/list', {}],
      ['tools/call', product],
    ];
    for (const [method, params] of operations) {
      const headers: Record<string, string> = { accept, cookie: 'private-cookie' };
      if (modern) {
        headers['mcp-protocol-version'] = version;
        headers['mcp-method'] = method;
        if (method === 'tools/call') headers['mcp-name'] = product.name;
      }
      const progress = method === 'tools/call' && accept === 'text/event-stream' ? { progressToken: 1 } : {};
      const request = () => post(method, { ...params, _meta: { ...(modern ? meta : {}), ...progress } }, headers);
      const response = await serve(request(), '192.0.2.8');
      const control = await baseline(request(), '192.0.2.8');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type')?.split(';')[0], accept);
      assert.equal(response.headers.get('mcp-session-id'), null);
      assert.equal(await response.text(), await control.text());
    }
    await drain();
    assert.deepEqual(calls, [['demo_discovery'], ['demo_list'], ['demo_tool']]);
  });
}

test('no catalog counts for unrelated traffic, notifications, protocol failures or tool errors', async () => {
  const events: string[] = [];
  const serve = createCatalogService(origin, event => events.push(event));
  for (const request of [
    new Request(origin + '/health'), new Request(endpoint),
    new Request(endpoint, { method: 'POST', body: '{' }),
    new Request(endpoint, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' }) }),
    post('ping'), post('server/discover'), post('tools/list', {}, { 'mcp-session-id': 'unknown' }),
    post('tools/list', {}, { accept: 'text/html' }),
    post('tools/list', {}, { 'mcp-protocol-version': version, 'mcp-method': 'tools/list' }),
    post('tools/call', { name: 'unknown' }),
    post('tools/call', { name: product.name, arguments: {} }),
    post('tools/call', { name: product.name, arguments: { id: 'missing-product' } }),
    post('tools/call', { name: product.name, arguments: { id: 'missing-product' } }, { accept: 'text/event-stream' }),
  ]) await (await serve(request)).text();
  await drain();
  assert.deepEqual(events, []);
});

test('privacy preferences, hosted Doctor and verification traffic suppress counts', async () => {
  const events: string[] = [];
  const serve = createCatalogService(origin, event => events.push(event));
  for (const [name, value] of [
    ['DNT', '1'], ['Sec-GPC', '1'], ['X-AgentGate-Check', '1'],
    ['User-Agent', 'AgentGate-Doctor (+https://bdbrown4.github.io/agentgate/doctor/)'],
  ]) {
    const headers = { [name]: value };
    for (const request of [post('initialize', init, headers), post('tools/list', {}, headers), post('tools/call', product, headers)]) {
      assert.ok((await (await serve(request)).json()).result);
    }
  }
  await (await serve(post('tools/list', {}, { dnt: '0' }))).text();
  await drain();
  assert.deepEqual(events, ['demo_list']);
});

test('throwing, rejected or pending counters cannot affect the response', { timeout: 3000 }, async () => {
  for (const counter of [
    () => { throw Error('counter unavailable'); },
    async () => { throw Error('counter rejected'); },
    () => new Promise<void>(() => {}),
  ]) {
    const serve = createCatalogService(origin, counter);
    const response = await serve(post('tools/call', product));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.structuredContent.id, 'olive-oil');
  }
  await drain();
});
