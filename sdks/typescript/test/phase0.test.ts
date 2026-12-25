import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAgentGateway } from '../src/gateway.ts';
import { authenticate } from '../src/middleware.ts';
import { Registry, RegistryConflictError } from '../src/registry.ts';

// ── helpers ──────────────────────────────────────────────────────────

const site = { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' };

const echoTool = (name = 'echo') => ({
  name,
  description: 'Echo the input.',
  public: true,
  inputSchema: { type: 'object' as const, properties: { text: { type: 'string' } } },
  handler: async (args: { text?: string }) => ({ content: [{ type: 'text', text: args.text ?? '' }] }),
});

const rpc = (gateway: ReturnType<typeof createAgentGateway>, body: unknown, headers: Record<string, string> = {}) =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  }));

const initialize = async (gateway: ReturnType<typeof createAgentGateway>, key?: string) => {
  const res = await rpc(gateway, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }, key ? { authorization: `Bearer ${key}` } : {});
  return { res, sessionId: res.headers.get('mcp-session-id')! };
};

// ── slice 1: Principal.id ────────────────────────────────────────────

test('API key principals get an id derived from the key, never the display name', async () => {
  const keys = [
    { key: 'alpha', name: 'acme' },
    { key: 'beta', name: 'acme' },
  ];
  const resolve = async (key: string) => {
    const out = await authenticate(new Request('http://localhost/', { headers: { authorization: `Bearer ${key}` } }), { keys });
    assert.ok('principal' in out);
    return out.principal;
  };
  const a = await resolve('alpha');
  const b = await resolve('beta');
  assert.equal(a.name, 'acme');
  assert.equal(a.id, `key:${createHash('sha256').update('alpha').digest('hex').slice(0, 8)}`);
  assert.notEqual(a.id, b.id);
});

test('anonymous principals get an isolated, unguessable id', async () => {
  const out = await authenticate(new Request('http://localhost/'), undefined);
  assert.ok('principal' in out);
  assert.notEqual(out.principal.id, 'anon', 'never a shared label');
  assert.match(out.principal.id, /^anon:req:[0-9a-f-]{36}$/);
  assert.equal(out.principal.anonymous, true);
  const again = await authenticate(new Request('http://localhost/'), undefined);
  assert.ok('principal' in again);
  assert.notEqual(again.principal.id, out.principal.id, 'two visitors are two principals');
});

test('an authenticator-provided id passes through the chain', async () => {
  const out = await authenticate(
    new Request('http://localhost/', { headers: { authorization: 'Bearer tok' } }),
    {},
    () => ({ id: 'oauth:client-1', name: 'oauth:client-1', scopes: ['*'], anonymous: false }),
  );
  assert.ok('principal' in out);
  assert.equal(out.principal.id, 'oauth:client-1');
});

test('two API keys sharing a display name own separate MCP sessions', async () => {
  const gateway = createAgentGateway({
    site,
    auth: { keys: [{ key: 'alpha', name: 'acme' }, { key: 'beta', name: 'acme' }] },
    mcp: { tools: [echoTool()] },
  });
  const { sessionId } = await initialize(gateway, 'alpha');
  const res = await rpc(gateway, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { authorization: 'Bearer beta', 'mcp-session-id': sessionId });
  assert.equal(res.status, 404);
});

test('two API keys sharing a display name cannot read each other\'s A2A tasks', async () => {
  const gateway = createAgentGateway({
    site,
    auth: { keys: [{ key: 'alpha', name: 'acme' }, { key: 'beta', name: 'acme' }] },
    a2a: {
      onMessage: () => ({ kind: 'task', id: 'task-1', status: { state: 'completed', timestamp: new Date().toISOString() } }),
    },
  });
  const a2a = (key: string, body: unknown) => gateway.handle(new Request('http://localhost/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  }));
  await a2a('alpha', { jsonrpc: '2.0', id: 10, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } });
  const got = await (await a2a('beta', { jsonrpc: '2.0', id: 11, method: 'tasks/get', params: { id: 'task-1' } })).json();
  assert.equal(got.error.code, -32001);
  // the owner can still read it
  const own = await (await a2a('alpha', { jsonrpc: '2.0', id: 12, method: 'tasks/get', params: { id: 'task-1' } })).json();
  assert.equal(own.result.id, 'task-1');
});

// ── slice 2: ctx.signal (L5) ─────────────────────────────────────────

test('tool handlers receive a live AbortSignal', async () => {
  let seen: AbortSignal | undefined;
  const gateway = createAgentGateway({
    site,
    mcp: { tools: [{ ...echoTool(), handler: async (_args: unknown, ctx: { signal: AbortSignal }) => { seen = ctx.signal; return { content: [{ type: 'text', text: 'ok' }] }; } }] },
  });
  await rpc(gateway, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } });
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen.aborted, false);
});

test('notifications/cancelled aborts an in-flight tool and suppresses its response', async () => {
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const gateway = createAgentGateway({
    site,
    mcp: {
      tools: [{
        ...echoTool('slow'),
        handler: (_args: unknown, ctx: { signal: AbortSignal }) => new Promise((resolve) => {
          markStarted();
          ctx.signal.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'aborted' }] }));
        }),
      }],
    },
  });
  const { sessionId } = await initialize(gateway);
  const call = rpc(gateway, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow', arguments: {} } }, { 'mcp-session-id': sessionId });
  await started;
  const cancel = await rpc(gateway, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'user' } }, { 'mcp-session-id': sessionId });
  assert.equal(cancel.status, 202);
  const res = await call;
  assert.equal(res.status, 202);
});

test('a tool that outlives its timeout is aborted and answered with an error', async () => {
  const gateway = createAgentGateway({
    site,
    mcp: {
      tools: [{
        ...echoTool('stuck'),
        timeoutMs: 10,
        handler: (_args: unknown, ctx: { signal: AbortSignal }) => new Promise((resolve) => {
          const done = () => resolve({ content: [{ type: 'text', text: `reason:${String(ctx.signal.reason)}` }] });
          if (ctx.signal.aborted) done();
          else ctx.signal.addEventListener('abort', done);
        }),
      }],
    },
  });
  const body = await (await rpc(gateway, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stuck', arguments: {} } })).json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /timed out/i);
});

// ── slice 3: internal registry ───────────────────────────────────────

test('registry rejects duplicate keys and names both owners', () => {
  const registry = new Registry<{ name: string }>((item) => item.name);
  registry.register({ name: 'orders' }, 'gateway');
  assert.throws(
    () => registry.register({ name: 'orders' }, 'billing-plugin'),
    (err: unknown) => err instanceof RegistryConflictError && /orders/.test(err.message) && /gateway/.test(err.message) && /billing-plugin/.test(err.message),
  );
});

test('registry revision advances on change so listChanged can follow it', () => {
  const registry = new Registry<{ name: string }>((item) => item.name);
  const before = registry.revision;
  registry.register({ name: 'a' });
  assert.notEqual(registry.revision, before);
});

test('tools added after start are visible to MCP, WebMCP and the server card', async () => {
  const gateway = createAgentGateway({ site, mcp: {} });
  gateway.registry.tools.register(echoTool('late'));
  const list = await (await rpc(gateway, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), ['late']);
  const script = await (await gateway.handle(new Request('http://localhost/webmcp.js'))).text();
  assert.match(script, /late/);
  const card = await (await gateway.handle(new Request('http://localhost/.well-known/mcp-server-card.json'))).json();
  assert.deepEqual(card.tools.map((t: { name: string }) => t.name), ['late']);
  const call = await (await rpc(gateway, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'late', arguments: { text: 'hi' } } })).json();
  assert.equal(call.result.content[0].text, 'hi');
});

test('capabilities reflect the registry at initialize time, not at mount time', async () => {
  const gateway = createAgentGateway({ site, mcp: {} });
  const first = await (await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.equal(first.result.capabilities.tools, undefined);
  gateway.registry.tools.register(echoTool('late'));
  const second = await (await rpc(gateway, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.ok(second.result.capabilities.tools);
});

test('skills added after start appear on the agent card', async () => {
  const gateway = createAgentGateway({ site, a2a: { skills: [{ id: 'orders', name: 'Orders', description: 'Look up orders.' }] } });
  gateway.registry.skills.register({ id: 'stock', name: 'Stock', description: 'Check stock.' });
  const card = await (await gateway.handle(new Request('http://localhost/.well-known/agent-card.json'))).json();
  assert.deepEqual(card.skills.map((s: { id: string }) => s.id), ['orders', 'stock']);
});

// ── slice 2 (A2A): tasks/cancel aborts an in-flight handler ──────────

const a2a = (gateway: ReturnType<typeof createAgentGateway>, body: unknown) =>
  gateway.handle(new Request('http://localhost/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

test('tasks/cancel aborts an in-flight A2A handler through ctx.signal', async () => {
  const gateway = createAgentGateway({
    site,
    a2a: {
      onMessage: async (message: any, ctx: { signal: AbortSignal }) => {
        if (!message.taskId) {
          return { kind: 'task', id: 'task-9', status: { state: 'working', timestamp: new Date().toISOString() } };
        }
        async function* events() {
          yield { kind: 'status-update', taskId: 'task-9', status: { state: 'working', timestamp: new Date().toISOString() } };
          const reason = await new Promise<string>((resolve) => {
            if (ctx.signal.aborted) resolve(String(ctx.signal.reason));
            else ctx.signal.addEventListener('abort', () => resolve(String(ctx.signal.reason)), { once: true });
          });
          yield {
            kind: 'status-update',
            taskId: 'task-9',
            status: { state: 'canceled', timestamp: new Date().toISOString(), message: { role: 'agent', parts: [{ kind: 'text', text: reason }] } },
          };
        }
        return events();
      },
    },
  });
  // Seed the task so tasks/cancel has something to own.
  const seeded = await (await a2a(gateway, { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'go' }] } } })).json();
  assert.equal(seeded.result.id, 'task-9');
  // Start a streaming continuation, then cancel it mid-flight.
  const res = await a2a(gateway, { jsonrpc: '2.0', id: 2, method: 'message/stream', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'more' }], taskId: 'task-9' } } });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /working/);
  const cancel = await (await a2a(gateway, { jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: { id: 'task-9' } })).json();
  assert.equal(cancel.result.status.state, 'canceled');
  let rest = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value);
  }
  assert.match(rest, /"text":"cancelled"/);
});

test('a cancellation is scoped to its caller: another principal cannot abort an in-flight request', async () => {
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  let finish: () => void = () => {};
  const gateway = createAgentGateway({
    site,
    auth: { keys: [{ key: 'a-key', name: 'a' }, { key: 'b-key', name: 'b' }] },
    mcp: {
      tools: [{
        ...echoTool('slow'),
        handler: () => new Promise((resolve) => {
          markStarted();
          finish = () => resolve({ content: [{ type: 'text', text: 'done' }] });
        }),
      }],
    },
  });
  const call = rpc(gateway, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'slow', arguments: {} } }, { authorization: `Bearer a-key` });
  await started;
  // b reuses a's request id on a different connection: it aborts nothing.
  const cancel = await rpc(gateway, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, { authorization: `Bearer b-key` });
  assert.equal(cancel.status, 202);
  finish();
  const res = await call;
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { result: { content: { text: string }[] } }).result.content[0].text, 'done');
});

test('the negotiated session version governs batching even without a header', async () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [echoTool()] } });
  const { sessionId } = await initialize(gateway);
  const res = await rpc(gateway, [{ jsonrpc: '2.0', id: 2, method: 'ping' }], { 'mcp-session-id': sessionId });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(Array.isArray(body), false);
  assert.equal(body.error.code, -32600);
  assert.match(body.error.message, /batches are not supported in MCP 2025-06-18/);
});

test('a header contradicting the negotiated session version is refused', async () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [echoTool()] } });
  const { sessionId } = await initialize(gateway);
  const res = await rpc(gateway, [{ jsonrpc: '2.0', id: 3, method: 'ping' }], {
    'mcp-session-id': sessionId,
    'mcp-protocol-version': '2024-11-05',
  });
  assert.equal(res.status, 400);
});
