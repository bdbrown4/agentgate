import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { loadWebMcp, webMcpManager, type WebMcpBridge } from '../src/webmcp.ts';

const origin = 'https://bakery.example';
const inputSchema = { type: 'object', properties: { quantity: { type: 'integer' } } };
const outputSchema = { type: 'object', properties: { total: { type: 'integer' } }, required: ['total'] } as const;
async function script(structured = true) {
  const handler = async () => ({ content: [{ type: 'text' as const, text: 'done' }] });
  const gateway = createAgentGateway({
    site: { name: 'Bakery', url: origin },
    webMcp: structured ? { credentials: 'omit', result: 'structured' } : undefined,
    auth: { keys: [{ key: 'test-only', scopes: ['orders'] }] },
    mcp: { tools: [
      { name: 'quote', title: 'Quote basket', description: 'Get a quote.', inputSchema, outputSchema, handler, public: true,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
      { name: 'prepare', description: 'Prepare checkout.', inputSchema, handler, public: true, annotations: { readOnlyHint: false } },
      { name: 'orders', description: 'Private orders.', inputSchema, handler, scopes: ['orders'] },
    ] },
  });
  return (await gateway.handle(new Request(origin + '/webmcp.js'))).text();
}

type Manager = NonNullable<ReturnType<typeof webMcpManager>>;
type Tool = Parameters<Manager['registerTool']>[0];
type Tag = { src: string; dataset: Record<string, string>; onload?: () => void; onerror?: () => void; remove(): void };
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Deliver the actual generated script separately from its load event, including after removal. */
function browser(t: TestContext, api: 'modern' | 'document' | 'navigator' | 'none' = 'modern') {
  const tags: Tag[] = [];
  const tools = new Map<string, Tool>();
  const registrations: string[] = [];
  const pending: Promise<void>[] = [];
  const manager: Manager = {
    waitForToolsUntil(ready) { pending.push(ready); },
    registerTool(tool, { signal }) {
      registrations.push(tool.name);
      if (tools.has(tool.name)) throw new Error('Duplicate tool');
      tools.set(tool.name, tool);
      if (api === 'modern') signal.addEventListener('abort', () => tools.delete(tool.name), { once: true });
    },
    ...(api !== 'modern' && { unregisterTool(name: string) { tools.delete(name); } }),
  };
  const dom = {
    currentScript: null as Tag | null,
    modelContext: api === 'document' ? manager : { getTools: () => [...tools.values()] },
    head: { appendChild(tag: Tag) { tags.push(tag); } },
    createElement(name: string): Tag {
      assert.equal(name, 'script');
      return { src: '', dataset: {}, remove() {
        const index = tags.indexOf(this);
        if (index >= 0) tags.splice(index, 1);
      } };
    },
  };
  function expose(key: string, value: unknown) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  expose('document', dom);
  expose('window', { toolManager: api === 'modern' ? manager : undefined });
  expose('location', new URL('/shop', origin));
  expose('navigator', { modelContext: api === 'navigator' ? manager : undefined });
  function deliver(source: string, fetch: Fetch = async () => assert.fail('Unexpected fetch'), tag = tags[0]) {
    assert.equal(tag.src, origin + '/webmcp.js');
    const count = registrations.length;
    dom.currentScript = tag;
    try { new Function('fetch', source)(fetch); } finally { dom.currentScript = null; }
    assert.equal(registrations.length, count, 'managed scripts must not auto-register');
    tag.onload?.();
  }
  return { tags, tools, registrations, pending, deliver };
}

test('managed WebMCP registers once with toolManager and shares a filtered, structured SSE client with page tools', async t => {
  const page = browser(t);
  const controller = new AbortController();
  let extensions!: WebMcpBridge;
  const ready = loadWebMcp({
    signal: controller.signal, allow: ['quote', 'orders'],
    async extend(bridge) {
      extensions = bridge;
      await bridge.register({ name: 'cart_quote', description: 'Quote this cart.', inputSchema },
        (args, signal) => bridge.call('quote', args, signal));
    },
  });
  assert.equal(page.pending.length, 1);
  assert.equal(page.pending[0], ready);
  let calls = 0;
  page.deliver(await script(), async (path, init) => {
    calls++;
    assert.equal(path, '/mcp');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).get('accept'), 'application/json, text/event-stream');
    const { id, method, params } = JSON.parse(String(init.body));
    assert.equal(method, 'tools/call');
    assert.deepEqual(params, { name: 'quote', arguments: { quantity: 2 } });
    const frames = [
      { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
      { jsonrpc: '2.0', id: 'unrelated', result: { structuredContent: { total: 99 } } },
      { jsonrpc: '2.0', id, result: { structuredContent: { total: 20 } } },
    ];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  });
  await ready;
  assert.deepEqual(page.registrations, ['quote', 'cart_quote']);
  assert.equal(extensions.has('quote'), true);
  for (const name of ['orders', 'prepare', 'cart_quote']) {
    assert.equal(extensions.has(name), false);
    await assert.rejects(extensions.call(name, {}), /Unavailable/);
  }
  const quote = page.tools.get('quote')!;
  assert.deepEqual(quote.naturalLanguageProperties, {
    title: 'Quote basket', description: 'Get a quote.', annotations: { readOnlyHint: true, effectHint: 'none' },
    inputSchema, outputSchema,
  });
  for (const tool of page.tools.values()) assert.deepEqual(await tool.execute({ quantity: 2 }), { total: 20 });
  assert.equal(calls, 2);
  controller.abort();
  assert.equal(page.tools.size, 0);
  assert.equal(page.tags.length, 0);
  await assert.rejects(quote.execute(), { name: 'AbortError' });
  assert.equal(calls, 2);
});

for (const api of ['modern', 'document', 'navigator'] as const) {
  test(api + ' exposes declared output schemas and only labels explicit reads as having no effects', async t => {
    const page = browser(t, api);
    const controller = new AbortController();
    let localCalls = 0;
    const ready = loadWebMcp({
      signal: controller.signal,
      async extend({ register }) {
        await register({ name: 'cart', description: 'Current cart.', inputSchema, outputSchema,
          annotations: { readOnlyHint: true } }, () => { localCalls++; return { total: 20 }; });
        await register({ name: 'other', description: 'No hints supplied.', inputSchema }, () => ({}));
      },
    });
    page.deliver(await script());
    await ready;
    const cart = page.tools.get('cart')!;
    for (const name of ['quote', 'cart']) {
      const tool = page.tools.get(name)!;
      assert.deepEqual(tool.outputSchema, outputSchema);
      assert.deepEqual(tool.annotations, { readOnlyHint: true });
      if (api === 'modern') {
        assert.deepEqual(tool.naturalLanguageProperties?.outputSchema, outputSchema);
        assert.deepEqual(tool.naturalLanguageProperties?.annotations, { readOnlyHint: true, effectHint: 'none' });
      } else assert.equal(tool.naturalLanguageProperties, undefined);
    }
    const prepare = page.tools.get('prepare')!;
    const other = page.tools.get('other')!;
    assert.deepEqual(prepare.annotations, { readOnlyHint: false });
    assert.equal(other.annotations, undefined);
    for (const tool of [prepare, other]) {
      assert.equal(Object.hasOwn(tool, 'outputSchema'), false);
      if (api === 'modern') {
        assert.deepEqual(tool.naturalLanguageProperties?.outputSchema, { type: 'object' });
        assert.deepEqual(tool.naturalLanguageProperties?.annotations, tool.annotations);
      }
    }
    assert.deepEqual(await cart.execute(), { total: 20 });
    controller.abort();
    await assert.rejects(cart.execute(), { name: 'AbortError' });
    assert.equal(localCalls, 1);
  });
}

test('toolManager preserves explicit page annotations without inventing trust or overriding an effect', async t => {
  const page = browser(t);
  const controller = new AbortController();
  // A page can pass richer browser metadata through a structurally typed object.
  const explicit = {
    write: { readOnlyHint: false, effectHint: 'consequential', outputTrustHint: 'untrusted' },
    caution: { readOnlyHint: true, effectHint: 'unknown' },
    preview: { readOnlyHint: true, audienceHint: 'developer' },
  };
  // A consumer passing a pre-built tool to the provider must still type-check.
  const direct = {
    name: 'direct', description: 'Write', inputSchema,
    naturalLanguageProperties: { description: 'Write', inputSchema, outputSchema, annotations: explicit.write },
    async execute() { return { total: 20 }; },
  };
  await webMcpManager()!.registerTool(direct, { signal: controller.signal });
  assert.equal(page.tools.get('direct')?.naturalLanguageProperties?.annotations, explicit.write);
  const ready = loadWebMcp({
    signal: controller.signal, allow: [],
    async extend({ register }) {
      for (const [name, annotations] of Object.entries(explicit)) {
        await register({ name, description: name, inputSchema, annotations: Object.freeze(annotations) }, () => ({}));
      }
    },
  });
  page.deliver(await script());
  await ready;
  for (const [name, annotations] of Object.entries(explicit)) {
    const tool = page.tools.get(name)!;
    assert.deepEqual(tool.annotations, annotations);
    assert.deepEqual(tool.naturalLanguageProperties?.annotations,
      name === 'preview' ? { ...annotations, effectHint: 'none' } : annotations);
  }
  controller.abort();
});

for (const api of ['document', 'navigator'] as const) {
  test('managed ' + api + '.modelContext keeps flat metadata, raw JSON results and legacy cleanup', async t => {
    const page = browser(t, api);
    const controller = new AbortController();
    const ready = loadWebMcp({ signal: controller.signal });
    const result = { content: [{ type: 'text', text: 'quoted' }], structuredContent: { total: 20 } };
    page.deliver(await script(false), async (_, init) => {
      assert.equal(init.credentials, 'same-origin');
      return Response.json({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, result });
    });
    await ready;
    assert.deepEqual(page.registrations, ['quote', 'prepare']);
    const quote = page.tools.get('quote')!;
    assert.equal(quote.title, 'Quote basket');
    assert.deepEqual(quote.annotations, { readOnlyHint: true });
    assert.deepEqual(page.tools.get('prepare')!.annotations, { readOnlyHint: false });
    assert.equal(quote.naturalLanguageProperties, undefined);
    assert.equal(Object.hasOwn(quote, 'outputSchema'), false);
    assert.deepEqual(await quote.execute(), result);
    controller.abort();
    assert.equal(page.tools.size, 0);
    assert.equal(page.tags.length, 0);
  });
}

test('raw WebMCP results do not advertise a schema for just the structured content', async t => {
  const page = browser(t);
  const controller = new AbortController();
  const ready = loadWebMcp({ signal: controller.signal });
  page.deliver(await script(false));
  await ready;
  assert.equal(Object.hasOwn(page.tools.get('quote')!, 'outputSchema'), false);
  assert.deepEqual(page.tools.get('quote')!.naturalLanguageProperties?.outputSchema, { type: 'object' });
  controller.abort();
});

test('a late script after abort cannot register or interfere with a new mount', async t => {
  const page = browser(t);
  const source = await script();
  const previous = new AbortController();
  const cancelled = loadWebMcp({ signal: previous.signal, extend: () => assert.fail('stale extension') });
  const stale = page.tags[0];
  previous.abort();
  await cancelled;
  assert.equal(page.tags.length, 0);
  const current = new AbortController();
  const ready = loadWebMcp({ signal: current.signal, allow: ['quote'] });
  page.deliver(source);
  await ready;
  page.deliver(source, undefined, stale);
  assert.deepEqual(page.registrations, ['quote']);
  assert.equal(page.tags.length, 1);
  current.abort();
  assert.equal(page.tools.size, 0);
});

test('structured mode rejects missing output and tool errors without falling back or retrying', async t => {
  const page = browser(t);
  const controller = new AbortController();
  const ready = loadWebMcp({ signal: controller.signal });
  const results = [{ content: [] }, { structuredContent: [] }, { isError: true, content: [{ text: 'Sold out' }] }];
  page.deliver(await script(), async (_, init) => {
    assert.ok(results.length);
    return Response.json({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, result: results.shift() });
  });
  await ready;
  const tool = page.tools.get('quote')!;
  await assert.rejects(tool.execute({}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(tool.execute(), /structured/);
  await assert.rejects(tool.execute(), /structured/);
  await assert.rejects(tool.execute(), /Sold out/);
  assert.equal(results.length, 0);
  controller.abort();
});

test('caller and navigation cancellation both reach ongoing WebMCP requests', async t => {
  const page = browser(t);
  const owner = new AbortController();
  const ready = loadWebMcp({ signal: owner.signal });
  const signals: AbortSignal[] = [];
  page.deliver(await script(), async (_, init) => {
    signals.push(init.signal!);
    return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
  });
  await ready;
  for (const cancelPage of [false, true]) {
    const caller = new AbortController();
    const result = page.tools.get('quote')!.execute({}, { signal: caller.signal });
    (cancelPage ? owner : caller).abort();
    await assert.rejects(result, { name: 'AbortError' });
    assert.equal(signals.at(-1)?.aborted, true);
  }
  assert.equal(signals.length, 2);
});

test('loader avoids blocked origins and pre-aborted mounts', async t => {
  const page = browser(t);
  const controller = new AbortController();
  await assert.rejects(loadWebMcp({ signal: controller.signal, src: 'https://other.example/webmcp.js' }), /same-origin/);
  controller.abort();
  await loadWebMcp({ signal: controller.signal });
  assert.equal(page.tags.length, 0);
});

test('loader avoids unsupported browsers', async t => {
  const unsupported = browser(t, 'none');
  await loadWebMcp({ signal: new AbortController().signal });
  assert.equal(unsupported.tags.length, 0);
});
