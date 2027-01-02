import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFederatedGateway, type FederatedMcp } from '../src/federation/index.ts';
import { rpc, getCard } from '../src/federation/http.ts';

const options = { site: { name: 'Front desk', url: 'https://shop.example' } };
const base = { namespace: 'stock', url: 'https://inventory.example/mcp', tools: { lookup: { public: true } } };

test('invalid declarations across the entire federation fail before discovery starts', async () => {
  let calls = 0;
  const source = { ...base, fetch: async () => { calls++; throw new Error('unexpected request'); } };
  const invalid: FederatedMcp[] = [
    { ...source, tools: {} }, { ...source, namespace: 'a__b' },
    { ...source, url: 'http://store.example' }, { ...source, url: 'http://localhost/mcp' },
    { ...source, url: 'https://name@store.example' }, { ...source, timeoutMs: 0 },
    { ...source, tools: { lookup: {} } },
    { ...source, tools: { lookup: { public: true, scopes: ['read'] } } },
    { ...source, tools: { lookup: { scopes: ['read'] } } },
    { ...source, tools: { lookup: { public: true, requiresApproval: true } } },
    { ...source, tools: { lookup: { public: true, annotations: { readOnlyHint: 'yes' as unknown as boolean } } } },
  ];
  for (const bad of invalid) {
    await assert.rejects(createFederatedGateway({ ...options, access: { requireExplicitPolicy: false } },
      { mcp: [{ ...source, namespace: 'first' }, bad] }), /Federation/);
  }
  const planner = { namespace: 'planner', public: true, url: 'https://planner.example/a2a', skills: ['pickup'], fetch: source.fetch };
  for (const agent of [{ ...planner, skills: [] }, { ...planner, public: false },
    { ...planner, skills: ['pickup', 'pickup'] }, { ...planner, cardUrl: 'https://other.example/card' }]) {
    await assert.rejects(createFederatedGateway(options, { mcp: [source], a2a: [agent] }), /Federation/);
  }
  await assert.rejects(createFederatedGateway(options, { mcp: [source, source] }), /duplicate namespace/);
  assert.equal(calls, 0);
});

test('empty federation keeps native discovery and optional features intact', async () => {
  const gateway = await createFederatedGateway(options, {});
  assert.deepEqual(gateway.tools.list(), []);
  assert.equal((await gateway.handle(new Request(options.site.url + '/health'))).status, 200);
});

test('SSE reader joins multi-line frames, matches the RPC ID and closes an open stream', async () => {
  let cancelled = false;
  const response = await rpc({ ...base, fetch: async (_, init) => {
    const id = JSON.parse(String(init?.body)).id;
    const stream = new ReadableStream({
      start(c) {
        const text = ': hello\r\ndata: {"jsonrpc":"2.0","method":"notice"}\r\r' +
          'data: {"id":7,"jsonrpc":"2.0","result":{}}\n\n' +
          'data: {"id":"' + id + '",\r\ndata: "jsonrpc":"2.0","result":{"name":"café"}}\r\n\r\n';
        for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte));
      },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  } }, 'tools/list', {});
  assert.deepEqual(response.result, { name: 'café' });
  assert.ok(cancelled);
});

test('RPC transport binds headers to service, honors deadlines and returns only matched replies', async () => {
  const host = { ...base, headers: () => ({ authorization: 'service', 'mcp-session-id': 'stale', cookie: 'wrong' }) };
  let calls = 0;
  const fetcher: typeof fetch = async (_, init) => {
    calls++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'service');
    assert.ok(!headers.has('cookie') && !headers.has('mcp-session-id'));
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    return Response.json({ skills: [] });
  };
  assert.deepEqual(await getCard({ ...host, fetch: fetcher }, 'https://inventory.example/card'), { skills: [] });
  await assert.rejects(getCard({ ...host, fetch: fetcher }, 'https://other.example/card'), /Federation/);
  assert.equal(calls, 1);
  for (const response of [
    Response.json({ jsonrpc: '2.0', id: 42, result: { data: true } }),
    Response.json({ why: 'private reason' }, { status: 500 }),
    new Response('nope', { headers: { 'content-type': 'text/plain' } }),
    new Response(new Uint8Array(4 * 1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
  ]) {
    await assert.rejects(rpc({ ...host, fetch: async () => response }, 'test', {}), { message: 'Federation request failed for stock' });
  }
  await assert.rejects(rpc({ ...host, timeoutMs: 15, headers: () => new Promise(() => {}), fetch: fetcher }, 'test', {}), /Federation/);
  assert.equal(calls, 1);
});
