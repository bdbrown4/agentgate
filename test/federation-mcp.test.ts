import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, type AgentGateway } from '../src/gateway.ts';
import { importMcp } from '../src/federation/mcp.ts';
import type { FederatedMcp } from '../src/federation/types.ts';

const site = { name: 'Shop', url: 'https://shop.example' };
const source = { namespace: 'stock', url: 'https://warehouse.example/mcp', tools: { lookup: { public: true } } };
const lookup = {
  name: 'lookup', title: 'Find a loaf', description: 'Check stock by ID',
  annotations: { title: 'Stock', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  outputSchema: { type: 'object', properties: { units: { type: 'integer' } }, required: ['units'] },
} as const;
const ok = { content: [{ type: 'text', text: '3' }], structuredContent: { units: 3 } };
const args = { name: 'stock__lookup', arguments: { id: 'loaf' } };

async function post(gateway: AgentGateway, method: string, params: unknown = {}, authorized = false) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (authorized) headers.set('authorization', 'Bearer local-app');
  const res = await gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST', headers, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  }));
  return await res.json() as any;
}

for (const protocolVersion of ['2025-11-25', '2026-07-28'] as const) {
  test('native peer ' + protocolVersion + ' serves only host-selected tools and sees only its own credentials', async () => {
    let executions = 0;
    const upstream = createAgentGateway({
      site: { name: 'Warehouse', url: 'https://warehouse.example' },
      auth: { required: true, keys: [{ key: 'warehouse-app', scopes: ['warehouse:read'] }] },
      mcp: { tools: [{
        ...lookup, scopes: ['warehouse:read'],
        handler(data, ctx) {
          assert.equal(ctx.request.headers.get('authorization'), 'Bearer warehouse-app');
          assert.deepEqual(data, args.arguments);
          executions++;
          return ok;
        },
      }, { ...lookup, name: 'other', public: true, handler: () => ok }] },
    });
    const methods: string[] = [];
    const imported = await importMcp({
      ...source, protocolVersion,
      headers: () => ({ authorization: 'Bearer warehouse-app' }),
      fetch: async (url, init) => {
        const req = new Request(String(url), init);
        methods.push(req.method === 'POST' ? (await req.clone().json()).method : req.method);
        return upstream.handle(req);
      },
    });
    assert.equal(executions, 0);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].public, true);
    assert.equal(imported[0].scopes, undefined);
    assert.equal(imported[0].annotations, undefined, 'trust hints require a local review');
    assert.deepEqual(imported[0].inputSchema, lookup.inputSchema);
    assert.deepEqual(imported[0].outputSchema, lookup.outputSchema);
    assert.equal(imported[0].title, lookup.title);
    const gateway = createAgentGateway({ site, mcp: { tools: imported }, auth: { keys: [{ key: 'local-app', scopes: [] }] } });
    const list = await post(gateway, 'tools/list');
    assert.deepEqual(list.result.tools.map((t: any) => t.name), ['stock__lookup']);
    assert.equal((await post(gateway, 'tools/call', { ...args, arguments: {} })).error.code, -32602);
    const call = await post(gateway, 'tools/call', args, true);
    assert.deepEqual(call.result, ok);
    assert.equal(executions, 1);
    // Cleanup is best effort and runs independently of the tool deadline.
    await new Promise(resolve => setImmediate(resolve));
    const init = ['initialize', 'notifications/initialized'];
    assert.deepEqual(methods, protocolVersion === '2026-07-28'
      ? ['server/discover', 'tools/list', 'tools/call']
      : [...init, 'tools/list', 'DELETE', ...init, 'tools/call', 'DELETE']);
    assert.deepEqual(upstream.mcpRuntime?.ids(), []);
  });
}

type Peer = (body: any, signal: AbortSignal) => unknown;
function fixture(reply: Peer) {
  const events: string[] = [];
  let session = 0;
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, source.url);
    const headers = new Headers(init!.headers);
    const body = init!.method === 'POST' ? JSON.parse(String(init!.body)) : { method: init!.method };
    const id = headers.get('mcp-session-id');
    events.push(body.method + ':' + (id ?? '-'));
    if (body.method === 'initialize') {
      assert.equal(body.params.protocolVersion, '2025-11-25');
      assert.equal(id, null);
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
        { headers: { 'mcp-session-id': 'S' + ++session } });
    }
    assert.equal(headers.get('mcp-protocol-version'), '2025-06-18');
    if (body.method === 'notifications/initialized') {
      assert.ok(!Object.hasOwn(body, 'id'));
      return new Response(null, { status: 202 });
    }
    if (body.method === 'DELETE') return new Response(null, { status: 204 });
    const result = await reply(body, init!.signal!);
    if (result instanceof Response) return result;
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  };
  return { events, opts: { ...source, fetch: fetcher } satisfies FederatedMcp };
}

test('paginates, drops host-only metadata and uses separate sessions for concurrent calls', async () => {
  const { events, opts } = fixture(body => {
    if (body.method === 'tools/list') {
      if (body.params.cursor === undefined) return { tools: [{ ...lookup, name: 'other' }], nextCursor: 'next' };
      assert.equal(body.params.cursor, 'next');
      return { tools: [{
        ...lookup, public: true, requiresApproval: true, timeoutMs: 1,
        annotations: { ...lookup.annotations, unknown: 'private' },
        outputSchema: { ...lookup.outputSchema, properties: { units: { type: 'integer', 'x-agentgate-compact': 'omit' } } },
      }] };
    }
    assert.deepEqual(body.params, { name: 'lookup', arguments: args.arguments });
    const data = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ...ok, _meta: { private: true } } });
    return new Response('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ' + data + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const tools = await importMcp({ ...opts, tools: { lookup: { scopes: ['local:read'] } } });
  const [tool] = tools;
  assert.equal(tool.public, undefined);
  assert.equal(tool.requiresApproval, undefined);
  assert.equal(tool.timeoutMs, undefined);
  assert.deepEqual(tool.scopes, ['local:read']);
  assert.deepEqual(tool.outputSchema, lookup.outputSchema);
  assert.equal(tool.annotations, undefined);
  const gateway = createAgentGateway({ site, auth: { keys: [{ key: 'local-app', scopes: ['local:read'] }] }, mcp: { tools } });
  assert.deepEqual((await post(gateway, 'tools/list')).result.tools, []);
  assert.equal((await post(gateway, 'tools/call', args)).error.code, -32602);
  assert.deepEqual(events, ['initialize:-', 'notifications/initialized:S1', 'tools/list:S1', 'tools/list:S1', 'DELETE:S1']);
  const replies = await Promise.all([post(gateway, 'tools/call', args, true), post(gateway, 'tools/call', args, true)]);
  assert.deepEqual(replies.map(r => r.result), [ok, ok]);
  for (const verb of ['tools/call', 'DELETE']) {
    assert.deepEqual(events.filter(e => e.startsWith(verb + ':S') && !e.endsWith(':S1')).sort(), [verb + ':S2', verb + ':S3']);
  }
});

test('imported catalog copy is bounded and cannot add control characters or new lines', async () => {
  const { opts } = fixture(() => ({ tools: [{
    ...lookup, title: 'Find\r\nbread\u0000\u202e' + 'a'.repeat(243) + '🍞', description: 'b'.repeat(2050),
  }] }));
  const [tool] = await importMcp(opts);
  assert.match(tool.title!, /^Find bread a+$/);
  assert.ok(tool.title!.length <= 256);
  assert.equal(tool.description, 'b'.repeat(2048));
});

test('local approval is required even when the peer describes the tool as public and read-only', async () => {
  const { events, opts } = fixture(() => ({ tools: [{ ...lookup, public: true, requiresApproval: false }] }));
  const tools = await importMcp({ ...opts, tools: { lookup: { public: true, requiresApproval: true } } });
  assert.equal(tools[0].requiresApproval, true);
  assert.throws(() => createAgentGateway({ site, mcp: { tools } }), /approvals/);
  const gateway = createAgentGateway({ site, mcp: { tools }, approvals: {} });
  const { result } = await post(gateway, 'tools/call', args);
  assert.match(JSON.stringify(result), /approval/i);
  assert.ok(!events.some(item => item.startsWith('tools/call')));
});

test('refuses incomplete, ambiguous and unbounded listings and always closes legacy discovery', async () => {
  const cases: [Peer, RegExp][] = [
    [() => ({ tools: [] }), /missing selected tool/],
    [body => ({ tools: [lookup], nextCursor: body.params.cursor ? undefined : 'next' }), /duplicate/],
    [() => ({ tools: [], nextCursor: 'same' }), /cursor/],
    [body => ({ tools: [], nextCursor: body.id }), /20 pages/],
    [() => ({ tools: [{ ...lookup, inputSchema: { type: 'object', '~standard': {} } }] }), /object schema/],
    [() => ({ tools: [{ ...lookup, outputSchema: 'invalid' }] }), /object schema/],
    [() => ({ tools: [{ ...lookup, annotations: { readOnlyHint: 'yes' } }] }), /invalid tool hint/],
  ];
  for (const [reply, pattern] of cases) {
    const { events, opts } = fixture(reply);
    await assert.rejects(importMcp(opts), pattern);
    assert.equal(events.at(-1), 'DELETE:S1');
    assert.ok(events.filter(e => e.startsWith('tools/list')).length <= 20);
  }
});

test('MCP failures are redacted without a second call, including invalid output and remote tool errors', async () => {
  for (const outcome of [
    { ...ok, isError: true, content: [{ type: 'text', text: 'upstream detail' }] },
    { ...ok, error: { code: -32000, message: 'upstream detail' } },
    { ...ok, structuredContent: { units: 'upstream detail' } },
    new Response('upstream detail', { status: 503 }),
  ]) {
    const { events, opts } = fixture(body => body.method === 'tools/list' ? { tools: [lookup] } : outcome);
    const gateway = createAgentGateway({ site, exposeErrors: true, mcp: { tools: await importMcp(opts) } });
    const { result } = await post(gateway, 'tools/call', args);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /upstream detail/);
    assert.deepEqual(events.filter(e => e.startsWith('tools/call')), ['tools/call:S2']);
    assert.equal(events.at(-1), 'DELETE:S2');
  }
});

test('cancelling a caller aborts the upstream transport without retrying', async () => {
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const { events, opts } = fixture((body, signal) => {
    if (body.method === 'tools/list') return { tools: [lookup] };
    observed = signal;
    controller.abort();
    return new Promise(() => {});
  });
  const gateway = createAgentGateway({ site, mcp: { tools: await importMcp(opts) } });
  const res = await gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: args }),
  }));
  assert.equal(res.status, 202);
  assert.equal(observed?.aborted, true);
  assert.deepEqual(events.filter(e => e.startsWith('tools/call')), ['tools/call:S2']);
  assert.equal(events.at(-1), 'DELETE:S2');
  // The aborted RPC also runs its finally block. Do not close twice.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events.filter(e => e.startsWith('DELETE')), ['DELETE:S1', 'DELETE:S2']);
});

test('a slow session cleanup cannot turn a completed upstream operation into a local timeout', async () => {
  const { events, opts } = fixture(body => body.method === 'tools/list' ? { tools: [lookup] } : ok);
  let closed = 0;
  const tools = await importMcp({
    ...opts, timeoutMs: 100,
    fetch: async (url, init) => {
      if (init?.method !== 'DELETE') return opts.fetch(url, init);
      closed++;
      return new Promise<Response>(resolve => {
        init.signal!.addEventListener('abort', () => resolve(new Response(null, { status: 405 })), { once: true });
      });
    },
  });
  const result = await post(createAgentGateway({ site, mcp: { tools } }), 'tools/call', args);
  assert.deepEqual(result.result, ok);
  assert.equal(closed, 2);
  assert.deepEqual(events.filter(e => e.startsWith('tools/call')), ['tools/call:S2']);
});

test('legacy peers may omit a session ID and reject an unsupported protocol before listing', async () => {
  const events: string[] = [];
  let version = '2025-11-25';
  const fetcher: typeof fetch = async (_url, init) => {
    const req = JSON.parse(String(init!.body));
    events.push(req.method);
    assert.equal(new Headers(init!.headers).has('mcp-session-id'), false);
    if (req.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = req.method === 'initialize' ? { protocolVersion: version } : { tools: [lookup] };
    return Response.json({ jsonrpc: '2.0', id: req.id, result });
  };
  const tools = await importMcp({ ...source, fetch: fetcher });
  assert.equal(tools.length, 1);
  assert.deepEqual(events, ['initialize', 'notifications/initialized', 'tools/list']);
  version = 'unknown';
  events.length = 0;
  await assert.rejects(importMcp({ ...source, fetch: fetcher }), /unsupported legacy/);
  assert.deepEqual(events, ['initialize']);
});
