import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createAgentGateway } from '../src/gateway.ts';
import { RegistryConflictError } from '../src/registry.ts';
import { MemoryStore } from '../src/state.ts';
import type { StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import type { GatewayPlugin, PluginApi } from '../src/gateway.ts';
import type { McpTool, McpToolResult } from '../src/surfaces/mcp.ts';
import type { StandardSchemaV1 } from '../src/types.ts';

/**
 * X1 extension-author fixture suite.
 *
 * Everything here uses only the public package surface (`src/index.ts` exports
 * plus documented adapter paths) - no private imports, no edits to the core.
 * Each section is one contract an extension author depends on:
 * registration, namespaces, collisions, schema conversion, hook order,
 * cancellation, authorization, redaction and store semantics.
 */

const site = { name: 'Extension Lab', url: 'https://extensions.example' };

const rpc = async (
  gateway: ReturnType<typeof createAgentGateway>,
  name: string,
  args: unknown,
  headers: Record<string, string> = {},
): Promise<McpToolResult & { jsonRpcError?: string; status: number }> => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = await res.json();
  if (body.error) return { status: res.status, content: [{ type: 'text', text: body.error.message }], jsonRpcError: body.error.message };
  return { status: res.status, ...body.result };
};

const listTools = async (gateway: ReturnType<typeof createAgentGateway>, headers: Record<string, string> = {}) => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }));
  const body = await res.json();
  return (body.result?.tools ?? []) as { name: string; inputSchema?: unknown; annotations?: unknown }[];
};

const echoTool = (name: string, extra: Partial<McpTool> = {}): McpTool => ({
  name,
  public: !extra.scopes?.length,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  handler: (args) => ({ content: [{ type: 'text', text: `echo ${(args as { text?: string }).text ?? ''}` }] }),
  ...extra,
});

const plugin = (name: string, setup: (api: PluginApi) => void, namespace?: string): GatewayPlugin => ({ name, namespace, setup });

// ── Registration ────────────────────────────────────────────────────
test('a plugin registers tools after startup and they are served on the next request', async () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [echoTool('existing')] } });
  assert.deepEqual((await listTools(gateway)).map((t) => t.name), ['existing']);

  gateway.use(plugin('inventory', (api) => {
    api.tool(echoTool('lookup'));
    assert.equal(api.name, 'inventory');
    assert.equal(api.namespace, undefined);
  }));

  assert.deepEqual((await listTools(gateway)).map((t) => t.name).sort(), ['existing', 'lookup']);
  assert.equal(gateway.registry.tools.ownerOf('lookup'), 'inventory');
  const out = await rpc(gateway, 'lookup', { text: 'sku-1' });
  assert.equal(out.content[0].text, 'echo sku-1');
});

// ── Namespaces ──────────────────────────────────────────────────────
test('a namespaced plugin prefixes tool, prompt and skill names but never resource URIs', () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [echoTool('lookup')] } });
  gateway.use(plugin('crm', (api) => {
    api.tool(echoTool('lookup'));
    api.resource({ uri: 'crm://accounts', name: 'accounts', mimeType: 'text/plain', read: () => ({ contents: [{ uri: 'crm://accounts', text: 'ok' }] }) });
    api.skill({ id: 'accounts', name: 'Accounts', description: 'Account lookup.' });
  }, 'crm'));

  assert.ok(gateway.registry.tools.has('lookup'), 'the unprefixed tool is untouched');
  assert.ok(gateway.registry.tools.has('crm__lookup'));
  assert.ok(gateway.registry.resources.has('crm://accounts'), 'resource URIs are identity, never prefixed');
  assert.ok(gateway.registry.skills.has('crm__accounts'));
});

test('the namespace can be overridden per use() call', () => {
  const gateway = createAgentGateway({ site });
  gateway.use(plugin('billing', (api) => api.tool(echoTool('charge')), 'billing'), { namespace: 'payments' });
  assert.ok(gateway.registry.tools.has('payments__charge'));

  const plain = createAgentGateway({ site });
  plain.use(plugin('billing', (api) => api.tool(echoTool('charge')), 'billing'), { namespace: false });
  assert.ok(plain.registry.tools.has('charge'));
});

// ── Collisions ──────────────────────────────────────────────────────
test('a duplicate tool name throws a loud conflict that names both owners', () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [echoTool('lookup')] } });
  assert.throws(
    () => gateway.use(plugin('inventory', (api) => api.tool(echoTool('lookup')))),
    (error: unknown) => {
      assert.ok(error instanceof RegistryConflictError);
      assert.equal(error.key, 'lookup');
      assert.equal(error.existingOwner, 'config');
      assert.equal(error.newOwner, 'inventory');
      assert.match(error.message, /already registered by "config"/);
      return true;
    },
  );
  assert.equal(gateway.registry.tools.ownerOf('lookup'), 'config', 'the original registration survives');
});

// ── Schema conversion ──────────────────────────────────────────────
test('a Standard Schema input is converted for tools/list and validated for tools/call', async () => {
  const nameSchema: StandardSchemaV1<unknown, { name: string }> = {
    '~standard': {
      version: 1,
      vendor: 'handmade',
      validate(value) {
        const name = (value as { name?: unknown } | null)?.name;
        if (typeof name !== 'string') return { issues: [{ message: 'Expected a string', path: ['name'] }] };
        return { value: { name: name.trim() } };
      },
    },
  };
  const gateway = createAgentGateway({
    site,
    mcp: {
      tools: [{ name: 'greet', public: true, inputSchema: nameSchema, handler: (args: { name: string }) => ({ content: [{ type: 'text', text: `hi ${args.name}` }] }) }],
      jsonSchema: (schema: StandardSchemaV1) => ({ type: 'object', description: `via ${schema['~standard'].vendor}` }),
    },
  });

  const [tool] = await listTools(gateway);
  assert.deepEqual(tool.inputSchema, { type: 'object', description: 'via handmade' }, 'a Standard Schema is listed as a converted JSON Schema');

  const ok = await rpc(gateway, 'greet', { name: '  Ada  ' });
  assert.equal(ok.content[0].text, 'hi Ada');
  const bad = await rpc(gateway, 'greet', { name: 42 });
  assert.ok(bad.isError === true || bad.jsonRpcError !== undefined, 'invalid arguments fail the call');
  assert.match(bad.content[0].text ?? '', /Expected a string/);
});

// ── Hook order ─────────────────────────────────────────────────────
test('hooks run in order around every call: before -> handler -> after', async () => {
  const order: string[] = [];
  const gateway = createAgentGateway({
    site,
    mcp: { tools: [{ ...echoTool('work'), handler: () => { order.push('handler'); return { content: [{ type: 'text', text: 'done' }] }; } }] },
    hooks: {
      beforeToolCall: (ctx) => { order.push(`before ${ctx.tool}`); },
      afterToolCall: (ctx, result) => { order.push(`after ${ctx.tool}`); return result; },
    },
  });
  await rpc(gateway, 'work', {});
  assert.deepEqual(order, ['before work', 'handler', 'after work']);
});

test('a before hook that returns a result short-circuits the handler', async () => {
  let ran = false;
  const gateway = createAgentGateway({
    site,
    mcp: { tools: [{ ...echoTool('work'), handler: () => { ran = true; return { content: [{ type: 'text', text: 'handler' }] }; } }] },
    hooks: { beforeToolCall: () => ({ content: [{ type: 'text', text: 'cache' }] }) },
  });
  const out = await rpc(gateway, 'work', {});
  assert.equal(out.content[0].text, 'cache');
  assert.equal(ran, false);
});

// ── Cancellation ──────────────────────────────────────────────────
test('the handler receives an AbortSignal that fires on timeout', async () => {
  let abortedWith: string | undefined;
  const gateway = createAgentGateway({
    site,
    mcp: {
      tools: [{
        ...echoTool('slow'),
        timeoutMs: 30,
        handler: (args, ctx) => new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            abortedWith = (ctx.signal.reason as Error | undefined)?.message ?? 'aborted';
            resolve({ content: [{ type: 'text', text: 'stopped early' }] });
          });
        }),
      }],
    },
  });
  await rpc(gateway, 'slow', {});
  assert.notEqual(abortedWith, undefined, 'the signal fires when the tool times out');
});

test('the handler always receives a live AbortSignal', async () => {
  let seen: AbortSignal | undefined;
  const gateway = createAgentGateway({ site, mcp: { tools: [{ ...echoTool('quick'), handler: (_a, ctx) => { seen = ctx.signal; return { content: [{ type: 'text', text: 'ok' }] }; } }] } });
  await rpc(gateway, 'quick', {});
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen!.aborted, false);
});

// ── Authorization ────────────────────────────────────────────────
test('a plugin tool with scopes is invisible and uncallable without them', async () => {
  const principals = {
    reader: { id: 'u-reader', name: 'Reader', anonymous: false, scopes: ['inventory:read'] },
    stranger: { id: 'u-stranger', name: 'Stranger', anonymous: false, scopes: [] },
  };
  const gateway = createAgentGateway({
    site,
    auth: { verify: (token) => principals[token as keyof typeof principals] },
    mcp: { tools: [echoTool('public')] },
  });
  gateway.use(plugin('inventory', (api) => api.tool(echoTool('lookup', { scopes: ['inventory:read'] }))));

  assert.deepEqual((await listTools(gateway)).map((t) => t.name), ['public'], 'anonymous sees only public tools');
  assert.deepEqual((await listTools(gateway, { authorization: 'Bearer stranger' })).map((t) => t.name), ['public']);
  assert.deepEqual((await listTools(gateway, { authorization: 'Bearer reader' })).map((t) => t.name).sort(), ['lookup', 'public']);

  const anonymous = await rpc(gateway, 'lookup', {});
  assert.equal(anonymous.isError, true, 'anonymous cannot call a scoped tool');
  assert.match(anonymous.content[0].text ?? '', /inventory:read/);
  const denied = await rpc(gateway, 'lookup', {}, { authorization: 'Bearer stranger' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text ?? '', /inventory:read/);
  const allowed = await rpc(gateway, 'lookup', { text: 'x' }, { authorization: 'Bearer reader' });
  assert.equal(allowed.content[0].text, 'echo x');
});

// ── Redaction ────────────────────────────────────────────────────
test('handler errors are redacted by default and verbatim only with exposeErrors', async () => {
  const broken = (): McpTool => ({ ...echoTool('boom'), handler: () => { throw new Error('db password=hunter2 unavailable'); } });

  const quiet = createAgentGateway({ site, mcp: { tools: [broken()] } });
  const redacted = await rpc(quiet, 'boom', {});
  assert.equal(redacted.isError, true);
  assert.doesNotMatch(redacted.content[0].text ?? '', /hunter2/);
  assert.match(redacted.content[0].text ?? '', /Internal tool error|failed/i);

  const loud = createAgentGateway({ site, exposeErrors: true, mcp: { tools: [broken()] } });
  const verbatim = await rpc(loud, 'boom', {});
  assert.equal(verbatim.isError, true);
  assert.match(verbatim.content[0].text ?? '', /hunter2/);
});

// ── Store semantics ────────────────────────────────────────────
const storeConformance = async (label: string, makeStore: () => StateStore) => {
  await test(`${label} satisfies the StateStore contract`, async () => {
    const store = makeStore();

    assert.equal(await store.get('missing'), undefined);

    await store.set('k1', { n: 1 });
    assert.deepEqual(await store.get('k1'), { n: 1 });
    await store.set('k1', { n: 2 });
    assert.deepEqual(await store.get('k1'), { n: 2 }, 'set overwrites');

    assert.deepEqual(await store.take('k1'), { n: 2 });
    assert.equal(await store.get('k1'), undefined, 'take removes');

    assert.equal(await store.incr('counter', 60), 1);
    assert.equal(await store.incr('counter', 60), 2, 'incr counts up atomically');

    await store.set('list:a', 1);
    await store.set('list:b', 2);
    assert.deepEqual(await store.list('list:'), ['list:a', 'list:b']);

    if (store.compareAndSet) {
      assert.equal(await store.compareAndSet('missing', undefined, 'x'), false, 'compareAndSet never creates a key');
      await store.set('cas', 'first');
      assert.equal(await store.compareAndSet('cas', 'first', 'second'), true, 'the matching expectation swaps');
      assert.equal(await store.compareAndSet('cas', 'first', 'third'), false, 'a stale expectation loses');
      assert.equal(await store.get('cas'), 'second');
    }

    await store.clear();
    assert.equal(await store.get('list:a'), undefined);
  });
};

await storeConformance('MemoryStore', () => new MemoryStore());
await storeConformance('SqliteStore', () => createSqliteStore(new DatabaseSync(':memory:')));
