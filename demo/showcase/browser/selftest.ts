// Self-test for the browser build: the same key checks as the Node e2e,
// run against the in-page fetch interceptor. Open the demo with
// ?selftest and read window.__selftest (also printed to the console).

declare global {
  interface Window { __selftest?: { name: string; ok: boolean; detail: string }[] }
}

const base = location.origin;
const OPERATOR = 'shop-operator-key';
const PUBLIC = 'shop-public-key';

const results: { name: string; ok: boolean; detail: string }[] = [];

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true, detail: '' });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  window.__selftest = results;
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const mcp = (body: unknown, key?: string, extra: Record<string, string> = {}) =>
  post('/mcp', body, { accept: 'application/json', ...(key ? { 'x-api-key': key } : {}), ...extra });

const a2a = (method: string, params: unknown) => post('/a2a', { jsonrpc: '2.0', id: `selftest-${method}`, method, params }, { accept: 'application/json' });

const textOf = (body: any): string => body?.result?.content?.map((c: any) => c.text).join('\n') ?? '';

async function sseEvents(res: Response): Promise<any[]> {
  const text = await res.text();
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
    try { return JSON.parse(data); } catch { return data; }
  });
}

export async function run(): Promise<void> {
  await check('products API serves the catalog', async () => {
    const body = await (await fetch('/api/products')).json();
    expect(body.products.length === 12, `expected 12 products, got ${body.products.length}`);
  });

  await check('llms.txt maps the agent surfaces', async () => {
    const text = await (await fetch('/llms.txt')).text();
    for (const needle of ['/mcp', '/a2a', 'ai-catalog.json']) expect(text.includes(needle), `missing ${needle}`);
  });

  await check('agent card advertises skills and streaming', async () => {
    const card = await (await fetch('/.well-known/agent-card.json')).json();
    expect(card.capabilities?.streaming === true, 'streaming capability');
    expect(card.skills?.map((s: { id: string }) => s.id).sort().join(',') === 'catalog-lookup,restock-report', 'skills');
  });

  await check('MCP initialize and tools/list', async () => {
    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } } });
    expect(init.headers.get('mcp-session-id'), 'session id');
    const list = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, OPERATOR)).json();
    expect(list.result?.tools?.length === 6, `6 tools, got ${list.result?.tools?.length}`);
  });

  await check('MCP tools/call searches the catalog', async () => {
    const body = await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'oil' } } }, OPERATOR)).json();
    expect(textOf(body).includes('Extra Virgin Olive Oil'), textOf(body));
  });

  await check('MCP enforces tool scopes', async () => {
    const body = await (await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_quote', arguments: { items: [{ id: 'salt', qty: 1 }] } } }, PUBLIC)).json();
    expect(body.error?.code === -32602, 'hidden tool');
    expect(body.error?.message === 'Unknown tool: create_quote', 'no scope details');
  });

  await check('MCP streams progress over SSE', async () => {
    const res = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'restock_forecast', arguments: { threshold: 10 }, _meta: { progressToken: 'selftest' } } }, OPERATOR, { accept: 'text/event-stream' });
    expect((res.headers.get('content-type') ?? '').includes('text/event-stream'), 'content-type');
    const events = await sseEvents(res);
    const progress = events.filter((e) => e?.method === 'notifications/progress');
    expect(progress.length >= 3, `progress events: ${progress.length}`);
    expect(events.some((e) => e?.result?.structuredContent?.lowStock), 'final result');
  });

  await check('A2A answers a catalog question', async () => {
    const body = await (await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'Do you have olive oil?' }] } })).json();
    expect(body.result?.kind === 'message', 'kind message');
    expect(body.result.parts[0].text.includes('Extra Virgin Olive Oil'), body.result.parts[0].text);
  });

  await check('A2A /report task reaches completion', async () => {
    const started = await (await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: '/report 12' }] } })).json();
    const id = started.result?.id;
    expect(id, 'task id');
    let task: any;
    for (let i = 0; i < 40; i++) {
      task = (await (await a2a('tasks/get', { id })).json()).result;
      if (task?.status?.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(task?.status?.state === 'completed', `state ${task?.status?.state}`);
    expect(Array.isArray(task.artifacts?.[0]?.parts?.[0]?.data?.lowStock), 'artifact data');
  });

  await check('OAuth full PKCE flow runs end to end', async () => {
    const body = await (await fetch('/api/oauth-demo', { method: 'POST' })).json();
    const bad = (body.steps ?? []).filter((s: any) => !s.ok);
    expect(body.steps?.length === 6 && bad.length === 0, `failed: ${bad.map((s: any) => s.title).join(', ')}`);
  });

  await check('placing an order decrements stock', async () => {
    const before = (await (await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_product', arguments: { id: 'salt' } } }, OPERATOR)).json()).result.structuredContent.stock;
    const res = await fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'selftest@example.com', items: [{ id: 'salt', qty: 1 }] }) });
    expect(res.status === 201, `status ${res.status}`);
    const after = (await (await mcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_product', arguments: { id: 'salt' } } }, OPERATOR)).json()).result.structuredContent.stock;
    expect(after === before - 1, `${before} -> ${after}`);
  });

  await check('audit stream delivers events to EventSource', async () => {
    const source = new (window as any).EventSource('/api/audit/stream');
    const event = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no audit event within 3s')), 3000);
      source.onmessage = (ev: MessageEvent) => { clearTimeout(timer); resolve(JSON.parse(ev.data)); };
      void fetch('/health');
    });
    source.close();
    expect(event.type, 'event has a type');
  });

  await check('WebMCP script registers the shop tools', async () => {
    const registered: any[] = [];
    const fake = { registerTool: (tool: any) => registered.push(tool) };
    (document as any).modelContext = fake;
    try {
      new Function(await (await fetch('/webmcp.js')).text())();
    } finally {
      delete (document as any).modelContext;
    }
    const names = registered.map((tool) => tool.name).sort();
    const publicTools = ['get_product', 'list_categories', 'restock_forecast', 'search_products'];
    expect(JSON.stringify(names) === JSON.stringify(publicTools), `registered ${names.join(', ')}`);
    const result: any = await registered.find((tool) => tool.name === 'search_products').execute({ query: 'oil' });
    expect(JSON.stringify(result).includes('Extra Virgin Olive Oil'), 'execute returns catalog data');
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`selftest: ${results.length - failed.length}/${results.length} passed`);
  for (const f of failed) console.log(`FAIL ${f.name}: ${f.detail}`);
}
