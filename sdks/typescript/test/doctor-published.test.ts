import assert from 'node:assert/strict';
import test from 'node:test';
import { createCatalogService } from '../../../demo/hosted/service.ts';
import { DoctorUsageError, probePublishedSite } from '../src/doctor.ts';
import { AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE } from '../src/surfaces/media-types.ts';

const origin = 'https://shop.example';
const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });
const catalog = (entries: unknown[]) => Response.json({ entries }, { headers: { 'content-type': AI_CATALOG_TYPE } });
const card = (remote: string) => ({ type: MCP_SERVER_CARD_TYPE, data: { remotes: [{ url: remote }] } });

// Check exactly which requests the per-run transport sees. No sockets or
// globally installed HTTP handlers are needed for this integration test.
async function run(handler: (request: Request) => Response | Promise<Response>, path = '/') {
  const requests: Request[] = [];
  const methods: string[] = [];
  const report = await probePublishedSite(origin + path, async (url, init) => {
    const request = new Request(url, init);
    requests.push(request);
    if (init.method === 'POST') methods.push(JSON.parse(String(init.body)).method);
    return handler(request);
  });
  for (const req of requests) {
    assert.equal(new URL(req.url).origin, origin);
    assert.equal(req.redirect, 'manual');
    assert.equal(req.headers.has('authorization'), false);
    assert.equal(req.headers.has('cookie'), false);
  }
  assert.equal(report.toolCalls, 0);
  assert.ok(methods.every(method => ['server/discover', 'initialize', 'notifications/initialized', 'tools/list'].includes(method)));
  return { report, requests, methods, paths: requests.map(r => new URL(r.url).pathname) };
}

test('published Doctor uses only the supplied transport and lists the hosted catalog without calling a tool', async t => {
  const unexpected = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected default transport'); });
  const { report, paths, methods } = await run(createCatalogService(origin));
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter(c => c.status === 'fail')));
  assert.equal(report.assessments.machineReadable.status, 'pass');
  assert.equal(report.assessments.textOnly.status, 'pass');
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.equal(report.tools.count, 3);
  assert.deepEqual(methods, ['server/discover', 'tools/list']);
  assert.equal(paths.filter(path => path === '/mcp/server-card').length, 1);
  assert.deepEqual(new Set(paths), new Set(['/', '/mcp', '/mcp/server-card', '/.well-known/mcp-server-card.json',
    '/.well-known/ai-catalog.json', '/llms.txt']));
  await assert.rejects(probePublishedSite(origin, undefined as never), DoctorUsageError);
  assert.equal(unexpected.mock.callCount(), 0);
});

test('an ordinary page still gets Markdown checks, with no guesses, script links or unrelated requests', async () => {
  const { report, requests, paths } = await run(request => {
    if (request.headers.get('accept') === 'text/markdown') {
      return new Response('# A shop', { headers: { vary: 'Accept', 'content-type': 'text/markdown' } });
    }
    return html('<head><link rel="alternate" type="text/markdown" href="/catalog.md"></head>' +
      '<a href="/docs/mcp/">Documentation</a><script>"/mcp";"/llms.txt";"/.well-known/ai-catalog.json"</script>');
  }, '/shop/');
  assert.equal(report.assessments.machineReadable.status, 'warn');
  assert.equal(report.assessments.connection.status, 'skip');
  assert.equal(report.assessments.connection.outcome, 'no-endpoint');
  assert.equal(report.assessments.textOnly.status, 'skip');
  assert.equal(report.checks.find(c => c.id === 'front-door.markdown')?.status, 'pass');
  assert.deepEqual(paths, ['/shop/', '/shop/', '/shop/', '/shop/']);
  assert.deepEqual(requests.map(r => r.method), ['GET', 'HEAD', 'GET', 'HEAD']);
});

test('non-HTML, oversized, redirected and unsuccessful initial pages stop before discovery', async () => {
  const links = '<head><link rel="mcp" href="/published"></head>';
  for (const page of [
    html(links, 404), html(links + 'a'.repeat(512 * 1024)), new Response(links),
    new Response(links, { headers: { 'content-type': 'application/not-html' } }),
    Response.redirect(origin + '/next'), Response.redirect('https://other.example/'),
  ]) {
    const { report, paths } = await run(() => page);
    assert.equal(report.incomplete, true);
    assert.equal(report.assessments.connection.outcome, 'incomplete');
    assert.deepEqual(paths, ['/']);
  }
});

test('published custom endpoints and direct MCP links report anonymous access requirements', async () => {
  for (const [markup, path, status] of [
    ['<head><link rel="mcp" href="/rpc"></head>', '/rpc', 401],
    ['<a href="/mcp">Connect</a>', '/mcp', 403],
  ] as const) {
    const { report, methods, paths } = await run(request => request.url === origin + '/' ? html(markup) : new Response(null, { status }));
    assert.equal(report.assessments.connection.outcome, status === 401 ? 'unauthorized' : 'forbidden');
    assert.deepEqual(methods, ['server/discover', 'initialize']);
    assert.deepEqual(new Set(paths), new Set(['/', path]));
  }
});

test('same-origin catalog cards and HTTP metadata select a published endpoint without a direct anchor', async () => {
  const { report, methods, paths } = await run(async request => {
    const path = new URL(request.url).pathname;
    if (path === '/') return new Response('<p>Connect at ' + origin + '/gateway</p>', {
      headers: { 'content-type': 'text/html', link: '</metadata>; rel="ai-catalog"' },
    });
    if (path === '/metadata') return catalog([card('/gateway')]);
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = await request.json();
    if (method === 'server/discover') return new Response(null, { status: 400 });
    if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shop', version: '1' },
    } }, { headers: { 'mcp-session-id': 'local-marker' } });
    assert.equal(request.headers.get('mcp-session-id'), 'local-marker');
    assert.equal(request.headers.get('mcp-protocol-version'), '2025-06-18');
    if (method === 'notifications/initialized') {
      assert.equal(id, undefined);
      return new Response(null, { status: 202 });
    }
    return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
  });
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.deepEqual(report.assessments.machineReadable.signals, ['ai-catalog']);
  assert.equal(report.assessments.textOnly.html, 'url');
  assert.deepEqual(methods, ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
  assert.deepEqual(new Set(paths), new Set(['/', '/metadata', '/gateway']));
});

test('a primed SSE stream can carry notifications, split lines and stay open after the matching reply', async () => {
  let cancelled = 0;
  const { methods, report } = await run(async request => {
    if (request.url === origin + '/') return html('<a href="/mcp">Connect</a>');
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = await request.json();
    const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
      : { tools: [], ttlMs: 0, cacheScope: 'private' };
    const encode = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of [': keep-alive\r\nid: 1\r\ndata: \r', '\n\r\n',
          'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
          'data: {"jsonrpc":"2.0","id":99,"result":{}}\r\r',
          'data: {"jsonrpc":"2.0",\r\ndata: "id":' + id + ',"result":' + JSON.stringify(result) + '}\r\r']) {
          controller.enqueue(encode.encode(chunk));
        }
      },
      cancel() { cancelled++; },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  });
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.deepEqual(methods, ['server/discover', 'tools/list']);
  assert.equal(cancelled, 2);
});

test('a malformed successful discovery does not trigger legacy negotiation or a partial listing', async () => {
  for (const change of [{ supportedVersions: ['2026-07-28', null] }, { supportedVersions: ['2099-01-01'] },
    { supportedVersions: [] }, { supportedVersions: undefined }, { supportedVersions: ['2025-11-25', null] },
    { serverInfo: null }, { _meta: null }, { capabilities: { tools: false } }, { protocolVersion: '2025-11-25' }]) {
    const { report, methods } = await run(async request => {
      if (request.url === origin + '/') return html('<a href="/mcp">Connect</a>');
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const { id } = await request.json();
      return Response.json({ jsonrpc: '2.0', id, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, ...change } });
    });
    assert.equal(report.assessments.connection.outcome, 'handshake-failed');
    assert.deepEqual(methods, ['server/discover']);
  }
});

test('a malformed discovery error cannot be hidden by a legacy retry', async () => {
  const error = { code: -32601, message: 'Unsupported method' };
  for (const change of [
    { error: 'invalid' }, { id: 2 }, { result: {} }, { method: 'initialize' },
    { error: { code: 1.5, message: 'invalid' } }, { error: { code: -32601 } },
    { jsonrpc: '1.0' }, { id: null },
  ]) {
    const { report, methods } = await run(async request => {
      if (request.url === origin + '/') return html('<a href="/mcp">Connect</a>');
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      const { id } = await request.json();
      return Response.json({ jsonrpc: '2.0', id, error, ...change });
    });
    assert.equal(report.assessments.connection.outcome, 'handshake-failed');
    assert.deepEqual(methods, ['server/discover']);
  }
});

test('direct and catalog metadata can describe an off-origin endpoint without requesting it', async () => {
  for (const link of ['<link rel="mcp" href="https://other.example/mcp">', '<link rel="ai-catalog" href="/catalog">']) {
    const { report, methods, paths } = await run(request => request.url === origin + '/' ? html('<head>' + link + '</head>') :
      catalog([card('https://other.example/mcp')]));
    assert.equal(report.assessments.connection.status, 'skip');
    assert.equal(report.assessments.connection.outcome, 'off-origin');
    assert.equal(report.checks.some(c => c.id === 'mcp.connection-card'), link.includes('ai-catalog'));
    assert.deepEqual(methods, []);
    assert.ok(paths.every(p => p === '/' || p === '/catalog'));
  }
});

test('catalog reads stop at eight card entries, with one GET per unique card and at most eight remotes per card', async () => {
  const entries = [
    { type: 'text/javascript', url: '/webmcp.js' },
    { type: 'application/json', url: '/data' },
    { type: MCP_SERVER_CARD_TYPE, url: '/card-0' },
    ...Array.from({ length: 10 }, (_, i) => ({ type: MCP_SERVER_CARD_TYPE, url: '/card-' + i })),
  ];
  const { report, methods, paths } = await run(request => {
    if (request.url === origin + '/') return new Response('<html></html>', {
      headers: { 'content-type': 'text/html', link: '</catalog>; rel="ai-catalog"' },
    });
    if (request.url === origin + '/catalog') return catalog(entries);
    const remotes = Array.from({ length: 8 }, (_, i) => ({ url: 'https://other.example/' + i }));
    return Response.json({ remotes: [...remotes, { url: '/ninth' }] }, { headers: { 'content-type': MCP_SERVER_CARD_TYPE } });
  });
  assert.equal(report.assessments.connection.outcome, 'off-origin');
  assert.deepEqual(methods, []);
  assert.deepEqual(paths.filter(path => path !== '/'), ['/catalog', '/card-0', '/card-1', '/card-2', '/card-3', '/card-4', '/card-5', '/card-6']);
});

test('a published card redirect never hands a request to another destination', async () => {
  const { paths, methods } = await run(request => {
    if (request.url === origin + '/') return html('<head><link rel="ai-catalog" href="/catalog"></head>');
    if (request.url === origin + '/catalog') return catalog([{ type: MCP_SERVER_CARD_TYPE, url: '/card' }]);
    return Response.redirect(origin + '/another-card');
  });
  assert.deepEqual(paths.filter(path => path !== '/'), ['/catalog', '/card']);
  assert.deepEqual(methods, []);
});
