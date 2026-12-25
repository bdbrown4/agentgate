import test from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { BaselineError, captureBaseline, compareBaseline } from '../src/baseline.ts';
import { probeSite } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const profile = { profile: 'public' };
const quote = {
  name: 'list_orders', title: 'My orders', description: 'Private descriptive text',
  inputSchema: { type: 'object', required: ['id', 'quantity'], properties: {
    id: { enum: ['a', 'b'] }, quantity: { type: 'integer' },
  } },
  outputSchema: { type: 'object', properties: { state: { enum: ['paid', 'open'] } } },
  annotations: { readOnlyHint: true, alternate: { notes: 'metadata' } },
};
const second = { name: 'prepare_checkout', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } };

function reply(res: ServerResponse, body: unknown, contentType = 'application/json') {
  res.setHeader('content-type', contentType);
  res.end(JSON.stringify(body));
}

// A live server changes its card and listing in lockstep. Ordinary Doctor
// correctly sees no discrepancy on either release.
async function release() {
  const state = {
    tools: [quote, second] as unknown[], card: undefined as unknown[] | undefined,
    name: 'shop', version: '1.0', protocolVersion: '2026-07-28', instructions: 'Private instructions',
    sessionId: '',
    page: 0, paginate: false, truncated: false, methods: [] as string[],
  };
  const site = await startDoctorSite({
    guides: false,
    async onRequest(req, res) {
      if (req.url === '/.well-known/mcp-server-card.json') reply(res, { tools: state.card ?? state.tools });
      if (req.method !== 'POST' || req.url !== '/mcp') return;
      let body = '';
      for await (const chunk of req) body += chunk;
      const { method, id } = JSON.parse(body);
      state.methods.push(method);
      if (method === 'server/discover' && state.protocolVersion !== '2026-07-28') {
        res.writeHead(400).end();
        return;
      }
      if (method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (method === 'server/discover' || method === 'initialize') {
        state.page = 0;
        if (state.sessionId) res.setHeader('mcp-session-id', state.sessionId);
        const { name, version, protocolVersion, instructions } = state;
        reply(res, { jsonrpc: '2.0', id, result: { serverInfo: { name, version }, protocolVersion, instructions,
          capabilities: { tools: {} }, ...(method === 'server/discover' ? { supportedVersions: [protocolVersion] } : {}) } });
      }
      if (method === 'tools/list') {
        const page = state.page++;
        const tools = state.paginate ? state.tools.slice(page, page + 1) : state.tools;
        const nextCursor = state.truncated || (state.paginate && !page) ? 'opaque-cursor' : undefined;
        reply(res, { jsonrpc: '2.0', id, result: { tools, nextCursor, ttlMs: 0, cacheScope: 'private' } });
      }
    },
  });
  return { state, site };
}

test('baseline uses one Doctor pass and detects drift even when the card and listing agree', async (t) => {
  const { state, site } = await release();
  t.after(() => site.close());
  state.paginate = true;
  const baseline = await captureBaseline(site.url, profile);
  assert.deepEqual(state.methods, ['server/discover', 'tools/list', 'tools/list']);
  assert.equal(baseline.kind, 'agentgate-baseline');
  assert.equal(baseline.serverName, 'shop');
  assert.equal(baseline.serverVersion, '1.0');
  assert.equal(baseline.registryVersion, null);
  assert.match(baseline.tools[0].inputSchema, /^sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(baseline), /Private|opaque-cursor|My orders|quantity|metadata/);
  state.tools = [quote, { ...second, annotations: { readOnlyHint: true, destructiveHint: false } }];
  const report = await probeSite(site.url);
  assert.equal(report.ok, true);
  assert.equal('instructions' in report, false);
  const result = await compareBaseline(site.url, baseline, profile);
  assert.equal(result.status, 'review');
  assert.deepEqual(result.changes, [
    { tool: 'prepare_checkout', field: 'annotations.readOnlyHint', before: false, after: true },
    { tool: 'prepare_checkout', field: 'annotations.destructiveHint', before: null, after: false },
  ]);
  state.tools = [quote, { ...second, annotations: {} }];
  const removed = await compareBaseline(site.url, baseline, profile);
  assert.deepEqual(removed.changes, [
    { tool: 'prepare_checkout', field: 'annotations.readOnlyHint', before: false, after: null },
  ]);
  assert.equal(site.toolCalls, 0);
});

test('a session or credential reflected in a contract identifier cannot become evidence', async (t) => {
  const { state, site } = await release();
  t.after(() => site.close());
  state.sessionId = 'private-session';
  const approved = await captureBaseline(site.url, profile);
  assert.doesNotMatch(JSON.stringify(approved), /private-session/);
  state.tools = [{ ...quote, name: 'tool-private-session' }];
  const result = await compareBaseline(site.url, approved, profile);
  assert.equal(result.status, 'inconclusive');
  assert.doesNotMatch(JSON.stringify(result), /private-session/);
  state.tools = [quote];
  state.name = 'shop-' + site.key;
  await assert.rejects(captureBaseline(site.url, {
    profile: 'staff', endpoint: site.origin + '/mcp', headers: { Authorization: 'Bearer ' + site.key },
  }), { status: 'inconclusive', message: 'credential material in an identifier' });
  assert.equal(site.toolCalls, 0);
});

test('canonical schema sets ignore order, positional and literal arrays keep it, wording and hints stay distinct', async (t) => {
  const { state, site } = await release();
  t.after(() => site.close());
  const tuple = [{ type: 'string' }, { type: 'number' }];
  const original = { ...quote, inputSchema: { ...quote.inputSchema, prefixItems: tuple },
    outputSchema: { const: { required: ['a', 'b'] } } };
  state.tools = [original, second];
  const baseline = await captureBaseline(site.url, profile);
  state.tools = [second, { ...original, inputSchema: {
    properties: { quantity: { type: 'integer' }, id: { enum: ['b', 'a'] } },
    required: ['quantity', 'id'], type: 'object', prefixItems: tuple,
  } }];
  assert.equal((await compareBaseline(site.url, baseline, profile)).status, 'pass');
  state.tools = [{ ...quote, title: 'New title', description: 'Different words',
    inputSchema: { ...quote.inputSchema, prefixItems: [...tuple].reverse() },
    outputSchema: { const: { required: ['b', 'a'] } }, annotations: { readOnlyHint: true } }, second];
  state.version = '1.1';
  state.instructions = 'Updated instructions';
  const result = await compareBaseline(site.url, baseline, profile);
  assert.equal(result.status, 'review');
  assert.deepEqual(result.changes.map(c => c.field),
    ['serverVersion', 'instructions', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations']);
  assert.doesNotMatch(JSON.stringify(result), /Different words|Updated instructions|New title|metadata/);
  assert.equal(site.toolCalls, 0);
});

test('complete empty listings support comparison while partial, invalid and inconsistent listings do not', async (t) => {
  const { state, site } = await release();
  t.after(() => site.close());
  state.tools = [];
  const empty = await captureBaseline(site.url, profile);
  assert.deepEqual(empty.tools, []);
  assert.equal((await compareBaseline(site.url, empty, profile)).status, 'pass');
  state.tools = [second];
  assert.deepEqual((await compareBaseline(site.url, empty, profile)).changes, [{ field: 'added', tool: second.name }]);
  const populated = await captureBaseline(site.url, profile);
  state.tools = [];
  assert.deepEqual((await compareBaseline(site.url, populated, profile)).changes, [{ field: 'removed', tool: second.name }]);
  state.truncated = true;
  const partial = await compareBaseline(site.url, populated, profile);
  assert.equal(partial.status, 'inconclusive');
  assert.deepEqual(partial.changes, []);
  state.truncated = false;
  state.tools = [second, second];
  await assert.rejects(captureBaseline(site.url, profile), BaselineError);
  state.tools = [second];
  state.card = [];
  assert.equal((await compareBaseline(site.url, populated, profile)).status, 'blocked');
  assert.equal(site.toolCalls, 0);
});

test('changed identity blocks, changed protocol requests review without comparing incompatible listings', async (t) => {
  const { state, site } = await release();
  t.after(() => site.close());
  const baseline = await captureBaseline(site.url, profile);
  state.name = 'another-shop';
  assert.equal((await compareBaseline(site.url, baseline, profile)).status, 'blocked');
  state.name = 'shop';
  state.protocolVersion = '2025-11-25';
  state.tools = [];
  const comparison = await compareBaseline(site.url, baseline, profile);
  assert.equal(comparison.status, 'review');
  assert.deepEqual(comparison.changes, [{ field: 'protocolVersion' }]);
  assert.equal(site.toolCalls, 0);
});

test('rejects malformed evidence and different callers or base paths before any HTTP request', async (t) => {
  let requests = 0;
  const site = await startDoctorSite({ legacyHandshakeOnly: true, onRequest() { requests++; } });
  t.after(() => site.close());
  const approved = await captureBaseline(site.url, profile);
  requests = 0;
  for (const patch of [
    { schemaVersion: 2 }, { normalizationVersion: 2 }, { kind: 'doctor' }, { endpoint: 'https://other.example/mcp' },
    { endpoint: approved.endpoint + '?secret=1234' }, { tools: [approved.tools[0], approved.tools[0]] },
    { tools: [{ ...approved.tools[0], inputSchema: 'invalid' }] }, { profile: 'another' },
    { siteUrl: site.origin + '/wrong' }, { extra: 'unexpected' }, { auth: 'x-api-key' },
  ]) {
    const result = await compareBaseline(site.url, { ...approved, ...patch }, profile);
    assert.equal(result.status, 'inconclusive');
    assert.deepEqual(result.changes, []);
  }
  for (const url of [site.url + '?secret=1234', site.url + '#fragment', site.url + 'a/../b', site.url + 'a%2Fb',
    site.url.replace('//', '//user:pass@'), 'http://store.example/']) {
    await assert.rejects(captureBaseline(url, profile), BaselineError);
  }
  await assert.rejects(captureBaseline(site.url, { ...profile, headers: { Authorization: 'Bearer value' } }), BaselineError);
  assert.equal(requests, 0);
  assert.equal(site.toolCalls, 0);
});

test('credentials stay on the fixed card and pinned POST, and a different endpoint never receives them', async (t) => {
  const sent: string[] = [];
  let changed = '', redirect = false;
  const site = await startDoctorSite({
    basePath: '/shop', requireMcpAuth: true,
    onRequest(req, res) {
      if (req.headers.authorization) sent.push(req.method + ' ' + req.url);
      if (changed && req.url === '/shop/mcp/server-card') {
        reply(res, { remotes: [{ url: changed }] }, 'application/mcp-server-card+json');
      }
      if (redirect && req.method === 'POST') {
        res.writeHead(307, { location: '/shop/other' });
        res.end();
      }
    },
  });
  t.after(() => site.close());
  const options = { profile: 'support', headers: { Authorization: 'Bearer ' + site.key } };
  const baseline = await captureBaseline(site.url, { ...options, endpoint: site.origin + '/shop/mcp' });
  assert.deepEqual(baseline.tools.map(t => t.name), ['admin_orders', 'list_orders']);
  assert.equal(JSON.stringify(baseline).includes(site.key), false);
  assert.deepEqual(sent, ['GET /shop/.well-known/mcp-server-card.json', 'POST /shop/mcp', 'POST /shop/mcp']);
  assert.equal((await compareBaseline(site.url, baseline, options)).status, 'pass');
  const wrong = await compareBaseline(site.url, baseline, { ...options, headers: { Authorization: 'Bearer no-access' } });
  assert.equal(wrong.status, 'inconclusive');
  assert.deepEqual(wrong.changes, []);
  for (changed of ['/shop/other', 'https://other.example/mcp', '/shop/mcp?secret=1234']) {
    sent.length = 0;
    const result = await compareBaseline(site.url, baseline, options);
    assert.equal(result.status, 'blocked');
    assert.doesNotMatch(JSON.stringify(result), /fixture-key|secret|other.example/);
    assert.deepEqual(sent, ['GET /shop/.well-known/mcp-server-card.json']);
  }
  changed = '';
  redirect = true;
  assert.equal((await compareBaseline(site.url, baseline, options)).status, 'blocked');
  assert.equal(sent.includes('POST /shop/other'), false);
  assert.equal(site.toolCalls, 0);
});
