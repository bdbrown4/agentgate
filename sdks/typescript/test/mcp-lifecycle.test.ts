import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway, type AgentGateway } from '../src/gateway.ts';
import type { AuditEvent } from '../src/types.ts';

const site = { name: 'Fixture', url: 'https://fixture.example' };
const rpc = (method: string, params: object = {}, key?: string, session?: string, id: string | number = 1) =>
  new Request(site.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json',
    ...(key && { authorization: 'Bearer ' + key }), ...(session && { 'mcp-session-id': session }) },
    body: JSON.stringify({ method, jsonrpc: '2.0', id, params }) });

async function start(g: AgentGateway, key?: string) {
  const reply = await g.handle(rpc('initialize', {}, key));
  const sid = reply.headers.get('mcp-session-id');
  assert.ok(sid);
  return sid;
}

test('legacy sessions evict only the caller’s own least recently used idle session', async () => {
  const g = createAgentGateway({ site, mcp: { maxSessions: 3, maxSessionsPerPrincipal: 2 },
    auth: { keys: [{ key: 'one' }, { key: 'two' }] } });
  const owner = await start(g, 'one');
  const a = await start(g);
  const b = await start(g);
  assert.equal((await g.handle(rpc('ping', {}, undefined, a))).status, 200);
  const c = await start(g);
  assert.deepEqual(new Set(g.mcpRuntime?.ids()), new Set([owner, a, c]));
  assert.equal((await g.handle(rpc('ping', {}, undefined, b))).status, 404);
  const denied = await g.handle(rpc('initialize', {}, 'two'));
  assert.equal(denied.headers.get('mcp-session-id'), null);
  assert.equal((await denied.json()).error.code, -32000);
  assert.equal((await g.handle(rpc('ping', {}, 'one', owner))).status, 200);
  assert.throws(() => createAgentGateway({ site, mcp: { maxSessionsPerPrincipal: -1 } }));
});

test('legacy SSE releases the session on a Fetch disconnect even without body cancellation', async () => {
  for (const early of [false, true]) {
    const g = createAgentGateway({ site, mcp: { maxSessions: 1 } });
    const id = await start(g);
    const abort = new AbortController();
    if (early) abort.abort();
    const response = await g.handle(new Request(site.url + '/mcp', {
      signal: abort.signal, headers: { 'mcp-session-id': id, accept: 'text/event-stream' },
    }));
    const reader = response.body!.getReader();
    try {
      if (!early) {
        assert.equal((await reader.read()).done, false);
        abort.abort();
      }
      assert.equal(g.mcpRuntime!.broadcast({ method: 'notifications/tools/list_changed' }), 0);
      assert.equal((await reader.read()).done, true);
      assert.notEqual(await start(g), id);
      await reader.cancel();
    } finally {
      g.mcpRuntime!.closeAll();
    }
  }
});

test('live streams keep their slot and close before shutdown waits for sockets', async () => {
  const g = createAgentGateway({ site, mcp: { maxSessions: 1 } });
  const session = await start(g);
  const reader = (await g.handle(new Request(site.url + '/mcp',
    { headers: { 'mcp-session-id': session, accept: 'text/event-stream' } }))).body!.getReader();
  assert.equal((await reader.read()).done, false);
  assert.equal((await (await g.handle(rpc('initialize'))).json()).error.code, -32000);
  g.mcpRuntime!.closeAll();
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(g.mcpRuntime!.ids(), []);
  assert.equal((await (await g.handle(rpc('initialize'))).json()).error.code, -32000);
});

test('a pending call holds a session and cancellation writes one negative audit event', { timeout: 4000 }, async () => {
  const events: AuditEvent[] = [];
  let signalStart!: () => void;
  const started = new Promise<void>(resolve => { signalStart = resolve; });
  const g = createAgentGateway({ site, onEvent: e => events.push(e), mcp: { maxSessions: 1, tools: [{
    name: 'slow', description: 'Wait', inputSchema: { type: 'object' }, public: true,
    async handler(_, context) {
      signalStart();
      await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
      return { content: [] };
    },
  }] } });
  const session = await start(g);
  const call = g.handle(rpc('tools/call', { name: 'slow' }, undefined, session));
  await started;
  assert.equal((await (await g.handle(rpc('initialize'))).json()).error.code, -32000);
  await g.handle(rpc('notifications/cancelled', { requestId: 1 }, undefined, session, 2));
  assert.equal((await call).status, 202);
  const audit = events.filter(e => e.type === 'tool_call');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].cancelled, true);
  assert.equal(audit[0].ok, false);
  assert.notEqual(await start(g), session);
});

test('unsafe ids and missing required prompt arguments never invoke handlers', async () => {
  let hits = 0;
  const g = createAgentGateway({ site, mcp: {
    prompts: [{ name: 'plan', arguments: [{ name: 'day', required: true }, { name: 'region' }],
      get() { hits++; return { messages: [] }; } }],
    tools: [{ name: 'inspect', public: true, inputSchema: { type: 'object' }, description: 'Inspect',
      handler() { hits++; return { content: [] }; } }],
  }, a2a: { onMessage: async () => { hits++; throw new Error('unexpected'); } } });
  for (const path of ['/mcp', '/a2a']) {
    const body = JSON.stringify({ jsonrpc: '2.0', method: path === '/mcp' ? 'tools/call' : 'message/send',
      params: { name: 'inspect' }, id: Number.MAX_SAFE_INTEGER + 1 });
    const response = await g.handle(new Request(site.url + path,
      { method: 'POST', body, headers: { 'content-type': 'application/json' } }));
    const doc = await response.json();
    assert.equal(doc.id, null);
    assert.equal(doc.error.code, -32600);
  }
  const missing = await g.handle(rpc('prompts/get', { name: 'plan', arguments: null }));
  assert.equal((await missing.json()).error.message, 'Missing required argument for plan: day');
  assert.equal(hits, 0);
  await g.handle(rpc('prompts/get', { name: 'plan', arguments: { day: 'Fri' } }));
  const req = rpc('tools/call', { name: 'inspect' });
  Object.defineProperty(req, 'signal', { value: undefined });
  assert.equal((await g.handle(req)).status, 200);
  assert.equal(hits, 2);
});
