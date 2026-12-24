import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { DoctorUsageError, probeSite, type DoctorReport } from '../src/doctor.ts';
import { publicLookup } from '../src/public-https.ts';
import { MCP_SERVER_CARD_TYPE } from '../src/surfaces/media-types.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const catalog = '/.well-known/ai-catalog.json';
const alias = '/.well-known/mcp/server-card.json';
const card = (url: string) => ({ remotes: [{ type: 'streamable-http', url }] });
const check = (report: DoctorReport, id: string) => report.checks.find(c => c.id === id)!;

test('a site mounted at a subpath needs independent, anonymous root discovery', async t => {
  let mode: 'missing' | 'linked' | 'inline' | 'legacy' | 'stale' = 'missing';
  const rootGets: string[] = [];
  const site = await startDoctorSite({
    basePath: '/shop',
    onRequest(req, res) {
      if (req.url !== catalog && req.url !== alias && req.url !== '/card') return;
      rootGets.push(req.url);
      assert.equal(req.headers['x-private'], undefined);
      const match = card('http://' + req.headers.host + '/shop/mcp');
      const other = card('http://' + req.headers.host + '/different');
      if (mode === 'missing' || (mode === 'legacy' && req.url === catalog) || (mode === 'inline' && req.url === alias)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === catalog) {
        const entry = mode === 'inline' ? { data: match } : { url: 'http://' + req.headers.host + '/card' };
        res.end(JSON.stringify({ entries: [{ type: MCP_SERVER_CARD_TYPE, ...entry }] }));
      } else res.end(JSON.stringify(mode === 'stale' ? other : match));
    },
  });
  t.after(site.close);
  const probe = () => probeSite(site.url, { domainRoot: true, headers: { 'x-private': 'local-value' } });
  const plain = await probeSite(site.url);
  assert.equal(check(plain, 'domain-root.mcp'), undefined);
  assert.deepEqual(rootGets, []);
  const missing = await probe();
  assert.equal(missing.assessments.connection.outcome, 'ready');
  assert.equal(check(missing, 'domain-root.mcp').status, 'fail');
  assert.equal(check(missing, 'domain-root.alias').status, 'skip');
  mode = 'linked';
  const linked = await probe();
  assert.equal(check(linked, 'domain-root.mcp').status, 'pass');
  assert.equal(check(linked, 'domain-root.alias').status, 'pass');
  assert.equal(rootGets.filter(p => p === '/card').length, 1);
  mode = 'inline';
  const inline = await probe();
  assert.equal(check(inline, 'domain-root.mcp').status, 'pass');
  assert.equal(check(inline, 'domain-root.alias').status, 'skip');
  mode = 'legacy';
  const legacy = await probe();
  assert.equal(check(legacy, 'domain-root.mcp').status, 'warn');
  assert.equal(check(legacy, 'domain-root.alias').status, 'pass');
  mode = 'stale';
  const stale = await probe();
  assert.equal(check(stale, 'domain-root.mcp').status, 'fail');
  assert.equal(check(stale, 'domain-root.alias').status, 'warn');
  assert.equal(stale.assessments.connection.outcome, 'ready');
  assert.equal(site.toolCalls, 0);
});

test('a legacy-only root may supply a non-default endpoint when regular discovery finds none', async t => {
  const site = await startDoctorSite({
    mcpAltPath: '/connect', homepageMode: 'off', surfaces: { aiCatalog: false },
    onRequest(req, res) {
      if (req.url === '/mcp' || req.url === '/.well-known/mcp-server-card.json') res.writeHead(404).end();
      if (req.url === alias) res.writeHead(200, { 'content-type': MCP_SERVER_CARD_TYPE })
        .end(JSON.stringify(card('http://' + req.headers.host + '/connect')));
    },
  });
  t.after(site.close);
  const report = await probeSite(site.url, { domainRoot: true });
  assert.equal(check(report, 'domain-root.mcp').status, 'warn');
  assert.equal(check(report, 'domain-root.alias').status, 'pass');
  assert.match(check(report, 'mcp.handshake').observed!, /\/connect/);
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.equal(site.toolCalls, 0);
});

test('the domain-only view does not rely on the authenticated catalog used by the ordinary probe', async t => {
  let authenticated = 0, anonymous = 0;
  const site = await startDoctorSite({
    onRequest(req, res) {
      if (req.url !== catalog && req.url !== alias) return;
      if (req.headers['x-private']) {
        authenticated++;
        return;
      }
      anonymous++;
      res.writeHead(403).end();
    },
  });
  t.after(site.close);
  const report = await probeSite(site.url, { domainRoot: true, headers: { 'x-private': 'only-for-normal-probes' } });
  assert.ok(authenticated > 0);
  assert.equal(anonymous, 2);
  assert.equal(check(report, 'mcp.connection-card').status, 'pass');
  assert.equal(check(report, 'domain-root.mcp').status, 'fail');
  assert.equal(check(report, 'domain-root.alias').status, 'warn');
  assert.equal(site.toolCalls, 0);
});

test('root checks reject malformed cards, tool inventories and non-Streamable remotes', async t => {
  const site = await startDoctorSite({
    basePath: '/mounted',
    onRequest(req, res) {
      const endpoint = 'http://' + req.headers.host + '/mounted/mcp';
      if (req.url === catalog) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        entries: [
          { type: 'text/plain', data: card(endpoint) },
          { type: MCP_SERVER_CARD_TYPE, data: card(endpoint), url: endpoint },
          { type: MCP_SERVER_CARD_TYPE, data: { remotes: [{ url: endpoint, type: 'sse' }] } },
          { type: MCP_SERVER_CARD_TYPE, data: card('/mounted/mcp') },
          { type: MCP_SERVER_CARD_TYPE, data: card(endpoint + '#not-a-remote') },
        ],
      }));
      if (req.url === alias) res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ transport: { url: endpoint } }));
    },
  });
  t.after(site.close);
  const report = await probeSite(site.url, { domainRoot: true });
  assert.equal(check(report, 'domain-root.mcp').status, 'fail');
  assert.equal(check(report, 'domain-root.alias').status, 'warn');
  assert.equal(site.toolCalls, 0);
});

const name = 'com.example/storefront';
const origin = 'https://shop.example';
const endpoint = origin + '/mcp';
const active = { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } };
const server = { name, version: '1.0.0', ...card(endpoint) };
const listing = { server, _meta: active };

// Site requests are local Fetch stubs. The registry is intercepted separately
// at the HTTPS socket layer so no live registry, resolver or MCP host is used.
function fixture(t: TestContext) {
  const requests: https.RequestOptions[] = [];
  const rpc: string[] = [];
  const response = { status: 200, body: JSON.stringify(listing) };
  t.mock.method(globalThis, 'fetch', async (target: URL, init: RequestInit) => {
    const url = String(target);
    if (url === origin + '/') return new Response('<a href="/mcp">Connect</a>', { headers: { 'content-type': 'text/html' } });
    if (url !== endpoint) return new Response(null, { status: 404 });
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { method, id } = JSON.parse(String(init.body));
    rpc.push(method);
    const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
      : { tools: [], cacheScope: 'private', ttlMs: 0 };
    return Response.json({ id, jsonrpc: '2.0', result });
  });
  t.mock.method(https, 'request', (options: https.RequestOptions, reply: (stream: PassThrough) => void) => {
    requests.push(options);
    return Object.assign(new EventEmitter(), {
      end() {
        const stream = Object.assign(new PassThrough(), {
          statusCode: response.status,
          rawHeaders: ['Content-Type', 'application/json', 'Location', 'https://other.example/'],
        });
        reply(stream);
        stream.end(response.body);
      },
    });
  });
  return { requests, rpc, response };
}

test('registry lookup is explicit, anonymous, pinned to the official API and cannot choose a remote', async t => {
  const { requests, rpc } = fixture(t);
  const options = { registry: name, headers: { 'x-private': 'local-value', authorization: 'Bearer local-only' } };
  const normal = await probeSite(origin, { domainRoot: true });
  assert.equal(check(normal, 'registry.mcp'), undefined);
  const disabled = await probeSite(origin, { ...options, domainRoot: true, disabledSurfaces: ['mcp'] });
  assert.equal(check(disabled, 'domain-root.mcp').status, 'skip');
  assert.equal(check(disabled, 'registry.mcp').status, 'skip');
  for (const registry of ['', 'example', 'com.example/storefront?x', 'https://other.example', 'com.example/../x']) {
    await assert.rejects(probeSite(origin, { registry }), DoctorUsageError);
  }
  assert.equal(requests.length, 0);
  const report = await probeSite(origin, options);
  assert.equal(check(report, 'registry.mcp').status, 'pass');
  assert.deepEqual(rpc, ['server/discover', 'tools/list', 'server/discover', 'tools/list']);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.hostname, 'registry.modelcontextprotocol.io');
  assert.equal(request.method, 'GET');
  assert.equal(request.path, '/v0.1/servers/com.example%2Fstorefront/versions/latest');
  assert.equal(request.lookup, publicLookup);
  assert.ok(request.signal instanceof AbortSignal);
  assert.doesNotMatch(JSON.stringify(request.headers), /cookie|authorization|local-|x-private/i);
});

test('a missing, inactive, stale or incorrect listing fails without following redirects or copying response text', async t => {
  const { requests, rpc, response } = fixture(t);
  const cases = [
    [404, 'private-content'], [302, ''], [200, 'not-json private-content'], [200, 'x'.repeat(1025)],
    [200, { server }], [200, { ...listing, server: { ...server, name: 'com.example/other' } }],
    [200, { server, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } } }],
    [200, { server, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: false } } }],
    [200, { ...listing, server: { ...server, ...card('https://other.example/private-content') } }],
    [200, { ...listing, server: { ...server, remotes: [{ url: endpoint, type: 'sse' }] } }],
  ] as const;
  for (const [status, body] of cases) {
    response.status = status;
    response.body = typeof body === 'string' ? body : JSON.stringify(body);
    const report = await probeSite(origin, { registry: name, allowCrossOrigin: true, maxResponseBytes: 1024 });
    assert.equal(check(report, 'registry.mcp').status, 'fail');
    assert.equal(report.ok, false);
    assert.doesNotMatch(JSON.stringify(report), /private-content/);
  }
  assert.equal(requests.length, cases.length);
  assert.ok(requests.every(r => r.hostname === 'registry.modelcontextprotocol.io'));
  assert.ok(rpc.every(method => ['server/discover', 'tools/list'].includes(method)));
});
