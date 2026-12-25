import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatDoctorReport, probePublishedSite, probeSite } from '../src/doctor.ts';

const origin = 'https://site.example';
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const initialized = { protocolVersion: versions[0], capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } };
const lookup = { name: 'lookup', description: 'Find a match.', inputSchema: { type: 'object' } };
const sequence = ['server/discover', 'initialize', 'notifications/initialized', 'tools/list'];

test('HTTP Doctor follows legacy-only successful discovery through initialization on the same session', async () => {
  const methods: string[] = [];
  const report = await probePublishedSite(origin, async (url, init) => {
    if (url.pathname === '/') return new Response('<a href="/mcp">Connect</a>', { headers: { 'content-type': 'text/html' } });
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method } = JSON.parse(String(init.body));
    methods.push(method);
    if (method === 'server/discover') {
      const body = JSON.stringify({ jsonrpc: '2.0', id, result: { supportedVersions: versions } });
      return new Response('event: message\ndata: ' + body + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: initialized },
      { headers: { 'mcp-session-id': 'test-session' } });
    assert.equal(init.headers.get('mcp-session-id'), 'test-session');
    assert.equal(init.headers.get('mcp-protocol-version'), versions[0]);
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id, result: { tools: [lookup] } });
  });
  assert.equal(report.handshake?.method, 'initialize');
  assert.equal(report.handshake.protocolVersion, versions[0]);
  assert.deepEqual(report.tools.listed, ['lookup']);
  assert.deepEqual(methods, sequence);
  assert.equal(report.toolCalls, 0);
});

test('stdio Doctor accepts a legacy-only version list on the original process', () => {
  const peer = `
    const expected = ${JSON.stringify(sequence)};
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method !== expected.shift()) process.exit(2);
      if (method === 'notifications/initialized') return;
      const result = method === 'server/discover' ? { supportedVersions: ${JSON.stringify(versions)} } :
        method === 'initialize' ? ${JSON.stringify(initialized)} : { tools: [${JSON.stringify(lookup)}] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  `;
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const run = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'doctor', '--stdio', '--json',
    '--expect-tools', 'lookup', '--', process.execPath, '-e', peer], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.handshake.method, 'initialize');
  assert.deepEqual(report.tools.listed, ['lookup']);
  assert.equal(report.toolCalls, 0);
});

test('Doctor prefers declared and conventional MCP routes over documentation suffixes', async t => {
  let html = '', endpoint = '', link = '';
  const posts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.origin, origin);
    const path = url.pathname;
    if (path === '/shop/') return new Response(html, { headers: { 'content-type': 'text/html', link } });
    if (init.method !== 'POST') return new Response(null, { status: path === endpoint ? 405 : 404 });
    posts.push(path);
    const { id, method } = JSON.parse(String(init.body));
    const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
      : { tools: [lookup], ttlMs: 0, cacheScope: 'private' };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const docs = '<a href="/docs/mcp">Guide</a>';
  for (const [page, selected, header] of [
    ['<head><link rel="mcp" href="/rpc"></head>' + docs, '/rpc'],
    [docs, '/via-http', '</via-http>; rel="mcp"'],
    [docs + '<a href="/mcp">Tools</a>', '/mcp'],
    [docs + '<a href="mcp">Tools</a>', '/shop/mcp'],
    [docs + '<a rel="external mcp" href="/other">Connect</a>', '/other'],
    ['<a href="/api/mcp">Tools</a>', '/api/mcp'],
  ]) {
    posts.length = 0;
    html = page;
    endpoint = selected;
    link = header ?? '';
    const report = await probeSite(origin + '/shop/', { disabledSurfaces: ['a2a', 'aiCatalog', 'llmsTxt', 'guides'] });
    assert.deepEqual(posts, [endpoint, endpoint], formatDoctorReport(report));
    assert.deepEqual(report.tools.listed, ['lookup']);
  }
});

test('tool names with terminal and bidirectional controls never reach the report', async () => {
  for (const name of ['café', 'a\u009bb', 'a\u061cb', 'a\u200eb', 'a\u202eb', 'a\u2069b']) {
    const report = await probePublishedSite(origin, async (url, init) => {
      if (url.pathname === '/') return new Response('<a href="/mcp">MCP</a>', { headers: { 'content-type': 'text/html' } });
      if (init.method !== 'POST') return new Response(null, { status: 405 });
      const { method, id } = JSON.parse(String(init.body));
      const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
        : { tools: [{ ...lookup, name }], ttlMs: 0, cacheScope: 'private' };
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    const valid = name === 'café';
    assert.equal(report.checks.find(c => c.id === 'mcp.tools-list')?.status, valid ? 'pass' : 'fail');
    assert.deepEqual(report.tools.listed, valid ? [name] : []);
    if (!valid) assert.equal((JSON.stringify(report) + formatDoctorReport(report)).includes(name), false);
  }
});
