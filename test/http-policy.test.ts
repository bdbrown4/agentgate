import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const site = { name: 'Shop', url: 'https://shop.example' };
const reader = 'https://reader.example';
const url = site.url + '/mcp';
const preflight = (target: string, headers: Record<string, string> = {}) => new Request(target, {
  method: 'OPTIONS', headers: { 'access-control-request-method': 'POST', ...headers },
});
const list = (target: string, headers: Record<string, string> = {}) => new Request(target, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});

test('MCP accepts native clients and the configured site with a matching authority', async () => {
  const gateway = createAgentGateway({ site });
  for (const req of [list(url), list(url, { origin: site.url, host: 'SHOP.example:443' })]) {
    const res = await gateway.handle(req);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).result.tools, []);
  }
});

test('MCP validates browser origins across methods, base paths and trailing slashes', async () => {
  const gateway = createAgentGateway({ site, basePath: '/api', cors: { origins: ['*'] } });
  for (const method of ['OPTIONS', 'GET', 'POST', 'DELETE', 'HEAD']) {
    const res = await gateway.handle(new Request(site.url + '/api/mcp/?v=1', {
      method, headers: { origin: reader },
    }));
    assert.equal(res.status, 403, method);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  const card = await gateway.handle(new Request(site.url + '/api/mcp/server-card', { headers: { origin: reader } }));
  assert.equal(card.status, 200);
  assert.equal(card.headers.get('access-control-allow-origin'), '*');
});

test('additional origins must be exact, serialized web origins', async () => {
  const gateway = createAgentGateway({ site, cors: { origins: [reader, 'null', reader + '/'] } });
  const res = await gateway.handle(list(url, { origin: reader }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), reader);
  for (const origin of ['null', reader + '/', reader + ':8080', 'http://reader.example']) {
    assert.equal((await gateway.handle(preflight(url, { origin }))).status, 403);
  }
});

test('MCP destinations and browser origins are independently configured', async () => {
  const alias = 'https://api.example:8443';
  const gateway = createAgentGateway({ site, mcp: { allowedHosts: ['api.example:8443'] } });
  assert.equal((await gateway.handle(list(alias + '/mcp'))).status, 200);
  assert.equal((await gateway.handle(preflight(alias + '/mcp', { origin: alias }))).status, 403);
  assert.equal((await gateway.handle(preflight('https://api.example/mcp'))).status, 403);
  assert.equal((await gateway.handle(list(url, { host: 'api.example:8443' }))).status, 403);
  assert.throws(() => createAgentGateway({ site, mcp: { allowedHosts: ['https://api.example'] } }), /allowedHosts/);
});

test('loopback development supports ephemeral ports and exact local browser origins', async () => {
  const gateway = createAgentGateway({ site });
  for (const local of ['http://localhost:3001', 'http://127.0.0.1:4050', 'http://[::1]:8081']) {
    assert.equal((await gateway.handle(list(local + '/mcp'))).status, 200);
    assert.equal((await gateway.handle(preflight(local + '/mcp', { origin: local }))).status, 204);
    assert.equal((await gateway.handle(preflight(local + '/mcp', { origin: 'http://localhost:9000' }))).status, 403);
    assert.equal((await gateway.handle(preflight(url, { origin: local }))).status, 403);
  }
});

test('an app with MCP disabled retains control of its own routes', async () => {
  const gateway = createAgentGateway({ site, surfaces: { mcp: false } });
  assert.equal((await gateway.handle(list(url, { origin: reader }))).status, 404);
});

test('browser preflight permits the headers required by stateless MCP calls', async () => {
  const g = createAgentGateway({ site, basePath: '/api', cors: { origins: [reader] } });
  const fields = ['content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name'];
  const res = await g.handle(preflight(site.url + '/api/mcp/', {
    origin: reader, 'access-control-request-headers': fields.join(', '),
  }));
  assert.equal(res.status, 204);
  const allowed = res.headers.get('access-control-allow-headers')?.toLowerCase().split(/, */);
  for (const key of fields) assert.ok(allowed?.includes(key), key);
  assert.equal(res.headers.get('access-control-allow-origin'), reader);
  assert.equal(res.headers.has('access-control-allow-credentials'), false);
});

test('private-network access requires a preflight, opt-in and an exact origin', async () => {
  const header = 'access-control-allow-private-network';
  const headers = { origin: reader, 'access-control-request-private-network': 'true' };
  const disabled = createAgentGateway({ site, cors: { origins: [reader] } });
  const wild = createAgentGateway({ site, cors: { origins: ['*'], allowPrivateNetwork: true } });
  const enabled = createAgentGateway({ site, cors: { origins: ['*', reader], allowPrivateNetwork: true } });
  assert.equal((await disabled.handle(preflight(url, headers))).headers.get(header), null);
  assert.equal((await wild.handle(preflight(site.url + '/health', headers))).headers.get(header), null);
  assert.equal((await enabled.handle(preflight(url, { origin: reader }))).headers.get(header), null);
  const plainOptions = new Request(url, { method: 'OPTIONS', headers });
  assert.equal((await enabled.handle(plainOptions)).headers.get(header), null);
  assert.equal((await enabled.handle(list(url, headers))).headers.get(header), null);
  const res = await enabled.handle(preflight(url, headers));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get(header), 'true');
  assert.equal(res.headers.get('access-control-allow-origin'), reader);
  assert.match(res.headers.get('vary') ?? '', /access-control-request-private-network/i);
  assert.match(res.headers.get('vary') ?? '', /origin/i);
});
