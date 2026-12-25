import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogService } from '../../../demo/hosted/service.ts';
import { checkPage, pageAddress } from '../../../demo/doctor/service.ts';
import { createHandler } from '../../../demo/doctor/api.ts';

const site = new URL('https://shop.example.com/');
const origin = 'https://bdbrown4.github.io';
const api = 'https://doctor.example';
const body = { url: site.href, authorized: true };
function post(data: unknown = body, headers: Record<string, string> = {}) {
  return new Request(api + '/check', {
    method: 'POST', body: JSON.stringify(data),
    headers: { origin, 'content-type': 'application/json', 'x-vercel-forwarded-for': '192.0.2.1', ...headers },
  });
}

test('hosted Doctor accepts HTTPS page paths without credentials, queries or fragments', () => {
  assert.equal(pageAddress('https://SHOP.example.com:443/store/')?.href, site.href + 'store/');
  for (const input of [null, 42, 'http://shop.example.com', 'https://guest@shop.example.com/',
    site.href + '?q=value', site.href + '#intro', 'https://shop.example.com:8080/', 'https://127.0.0.1/',
    'https://localhost/', 'https://store.local/', site.href + 'a'.repeat(512)]) {
    assert.equal(pageAddress(input), undefined, String(input));
  }
});

test('the hosted report checks the demo in memory and omits site content, tool names and request headers', async () => {
  const serve = createCatalogService(site.origin);
  const requests: Request[] = [];
  const handler = createHandler((page, signal) => checkPage(page, signal, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request.clone());
    return serve(request);
  }));
  const response = await handler(post());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.match(response.headers.get('cache-control')!, /no-store/);
  const report = await response.json();
  for (const key of ['machineReadable', 'textOnly', 'connection']) assert.equal(report.assessments[key].status, 'pass');
  assert.equal(report.tools, 3);
  assert.equal(report.toolCalls, 0);
  assert.doesNotMatch(JSON.stringify(report), /shop\.example|Mentor Kitchen|mentor-kitchen|get_product|list_categories|search_products|olive-oil|inputSchema/);
  assert.ok(requests.every(r => r.redirect === 'manual' && r.credentials === 'omit' &&
    !r.headers.has('x-vercel-forwarded-for') && !r.headers.has('origin')));
  const posts = requests.filter(r => r.method === 'POST');
  const rpc = await Promise.all(posts.map(async r => (await r.json()).method));
  assert.deepEqual(rpc, ['server/discover', 'tools/list']);
  assert.deepEqual(posts.map(r => r.headers.get('mcp-method')), rpc);
});

test('hosted legacy handshake completes before listing and never exposes a session', async () => {
  const methods: string[] = [];
  const report = await checkPage(site, new AbortController().signal, async (url, init) => {
    if (url.pathname === '/') return new Response('<a href="/mcp">Connect</a>', { headers: { 'Content-Type': 'text/html' } });
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body));
    methods.push(method);
    if (method === 'server/discover') return new Response(null, { status: 400 });
    if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2025-11-25', serverInfo: { name: 'shop', version: '1' }, capabilities: { tools: {} },
    } }, { headers: { 'mcp-session-id': 'private-marker' } });
    assert.equal(init.headers.get('mcp-session-id'), 'private-marker');
    assert.equal(init.headers.get('mcp-protocol-version'), '2025-11-25');
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
  });
  assert.equal(report.tools, 0);
  assert.equal(report.toolCalls, 0);
  assert.deepEqual(methods, ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
  assert.doesNotMatch(JSON.stringify(report), /private-marker/);
});

test('a redirection, a non-HTML page or cancellation ends the run without following links', async () => {
  const signal = new AbortController().signal;
  const requests: string[] = [];
  await assert.rejects(checkPage(site, signal, async url => {
    requests.push(url.href);
    return Response.redirect(site.href + 'store/');
  }), { reason: 'redirect' });
  await assert.rejects(checkPage(site, signal, async url => {
    requests.push(url.href);
    return Response.json({ url: site.href + 'mcp' });
  }), { reason: 'html' });
  await assert.rejects(checkPage(site, AbortSignal.abort(), async url => {
    requests.push(url.href);
    return new Response();
  }), { reason: 'timeout' });
  assert.deepEqual(requests, [site.href, site.href]);
});

test('the API requires the Pages origin, explicit permission and a public URL without extra options', async () => {
  let runs = 0;
  const handler = createHandler(async () => { runs++; throw new Error(); });
  assert.deepEqual(await (await handler(new Request(api + '/health'))).json(), { ok: true });
  const preflight = await handler(new Request(api + '/check', { method: 'OPTIONS', headers: { origin } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-methods')!, /POST/);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  const other = await handler(post(body, { origin: 'https://other.example.com' }));
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  assert.equal((await handler(post(body, { 'content-type': 'text/plain' }))).status, 415);
  for (const data of [{ url: site.href }, { ...body, authorized: false }, { ...body, headers: {} },
    { ...body, url: site.href + '?q=value' }]) {
    assert.equal((await handler(post(data))).status, 400);
  }
  const oversized = new Request(post(), { body: ' '.repeat(1024) + JSON.stringify(body) });
  assert.equal((await handler(oversized)).status, 400);
  assert.equal(runs, 0);
});

test('the worker releases a busy host after failure, redacts errors and limits runs per caller', async () => {
  let runs = 0;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const handler = createHandler(async () => {
    runs++;
    started();
    await pending;
    throw new Error('detail from remote site');
  });
  const first = handler(post());
  await ready;
  const second = { 'x-vercel-forwarded-for': '192.0.2.2' };
  const busy = await handler(post(body, second));
  assert.equal(busy.status, 429);
  assert.ok(Number(busy.headers.get('retry-after')) > 0);
  finish();
  assert.deepEqual(await (await first).json(), { error: 'unavailable' });
  for (let i = 1; i < 6; i++) assert.equal((await handler(post())).status, 422);
  assert.equal((await handler(post())).status, 429);
  assert.equal((await handler(post(body, second))).status, 422);
  assert.equal(runs, 7);
});
