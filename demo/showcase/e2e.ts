// End-to-end vetting for the showcase app: boots the real server and
// exercises every agentgate surface over HTTP. Run from the repo root:
//   node --experimental-strip-types demo/showcase/e2e.ts

import { spawn } from 'node:child_process';
import assert from 'node:assert';

const PORT = 8799;
const base = `http://localhost:${PORT}`;
const OPERATOR = 'shop-operator-key';
const PUBLIC = 'shop-public-key';

const server = spawn(process.execPath, ['--experimental-strip-types', 'demo/showcase/server.ts'], {
  // Test the same offline keyword mode as Pages even on a developer's machine.
  env: { ...process.env, PORT: String(PORT), SUBQ_API_KEY: '', SUBQ_SIDECAR_URL: '', SUBQ_MODEL: '' },
  stdio: ['ignore', 'ignore', 'inherit'],
});
// If the port is already taken the server exits at once - without this the
// e2e would silently test whatever stale server holds the port.
let serverExit: number | null = null;
server.on('exit', (code) => {
  serverExit = code ?? -1;
});

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}\n     ${err instanceof Error ? err.message.split('\n')[0] : err}`);
  }
}

const json = async (res: Response): Promise<any> => {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
};

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const mcp = (body: unknown, key?: string, extra: Record<string, string> = {}) =>
  post('/mcp', body, { accept: 'application/json', ...(key ? { 'x-api-key': key } : {}), ...extra });

const a2a = (method: string, params: unknown, key?: string, extra: Record<string, string> = {}) =>
  post('/a2a', { jsonrpc: '2.0', id: `e2e-${method}`, method, params }, { accept: 'application/json', ...(key ? { 'x-api-key': key } : {}), ...extra });

const tool = (name: string, args: unknown, key?: string) =>
  mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, key);

const textOf = (body: any): string => body?.result?.content?.map((c: any) => c.text).join('\n') ?? '';

async function sseEvents(res: Response): Promise<any[]> {
  const text = await res.text();
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
    try { return JSON.parse(data); } catch { return data; }
  });
}

async function waitForServer(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (serverExit !== null) throw new Error(`the showcase server exited (code ${serverExit}) before answering - is port ${PORT} already in use?`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not start');
}

async function main(): Promise<void> {
  await waitForServer();

  // ── Pages and static assets ────────────────────────
  await check('storefront page serves HTML', async () => {
    const res = await fetch(base + '/');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.ok(html.includes('Mentor Kitchen Supply'));
    assert.ok(html.includes('rel="ai-catalog"'), 'page links the AI catalog');
    assert.match(html, /<link rel="mcp" href="\/mcp">/);
    assert.match(html, /<link rel="alternate" type="text\/markdown" href="\/catalog\.md">/);
    assert.match(res.headers.get('link') ?? '', /<\/mcp>; rel="mcp"/);
    assert.match(res.headers.get('vary') ?? '', /Accept/i);
    assert.match(html, /<form [^>]*toolname="filter_catalog"/);
    assert.doesNotMatch(html, /toolautosubmit/);
    assert.match(html, /Before checkout/);
    assert.equal(html.match(/<article class="product"/g)?.length, 12);
    const menu = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? '{}');
    const items = menu.hasMenu.hasMenuItem;
    assert.equal(items.length, 12);
    assert.equal(new Set(items.map((p: { '@id': string }) => p['@id'])).size, 12);
    assert.equal(items[0].offers.price, '4.99');
    assert.equal(items[0].url, base + '/?product=salt');
    assert.equal(items[0].image, base + '/img/salt.png');
    const image = await fetch(items[0].image);
    assert.equal(image.headers.get('content-type'), 'image/png');
    await image.arrayBuffer();
    assert.ok(html.includes('/console'), 'page links the console');
  });

  await check('Markdown alternate and negotiated storefront share the catalog and checkout terms', async () => {
    const res = await fetch(base + '/', { headers: { accept: 'text/markdown' } });
    assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
    assert.match(res.headers.get('vary') ?? '', /Accept/i);
    const text = await res.text();
    assert.ok(text.includes(base + '/mcp'));
    assert.ok(text.includes('Before checkout') && text.includes('no real payment'));
    assert.equal(text.match(/\?product=/g)?.length, 12);
    assert.equal(await (await fetch(base + '/catalog.md')).text(), text);
  });

  await check('console page serves HTML', async () => {
    const res = await fetch(base + '/console');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('MCP playground') && html.includes('OAuth 2.1') && html.includes('Audit trail'));
  });

  await check('static css and js are served', async () => {
    for (const path of ['/styles.css', '/app.js', '/console.js']) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      const type = res.headers.get('content-type') ?? '';
      assert.match(type, path.endsWith('.css') ? /text\/css/ : /javascript/);
      await res.text();
    }
  });

  await check('unknown app path is a 404', async () => {
    const res = await fetch(base + '/nope');
    assert.equal(res.status, 404);
  });

  // ── Discovery surfaces ────────────────────────────
  await check('llms.txt maps the agent surfaces', async () => {
    const res = await fetch(base + '/llms.txt');
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
    for (const needle of ['# Mentor Kitchen Supply', '/mcp', '/a2a', 'ai-catalog.json', '/webmcp.js']) assert.ok(body.includes(needle), needle);
  });

  await check('ai-catalog.json is valid and advertised via Link header', async () => {
    const res = await fetch(base + '/.well-known/ai-catalog.json');
    const body = await json(res);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(body.entries) && body.entries.length > 0, 'entries');
    const health = await fetch(base + '/health');
    assert.match(health.headers.get('link') ?? '', /rel="ai-catalog"/);
  });

  await check('agent card advertises skills and streaming', async () => {
    const card = await json(await fetch(base + '/.well-known/agent-card.json'));
    assert.equal(card.name, 'Mentor Kitchen Supply');
    assert.equal(card.capabilities.streaming, true);
    assert.deepEqual(card.skills.map((skill: { id: string }) => skill.id).sort(), ['catalog-lookup', 'restock-report']);
    assert.ok(card.url.includes('/a2a'));
  });

  await check('mcp server card lists the tools', async () => {
    // Per-principal discovery: anonymous callers see the public tools only,
    // and a key sees the scoped tools it may actually call.
    const anon = JSON.stringify(await json(await fetch(base + '/.well-known/mcp-server-card.json')));
    assert.ok(anon.includes('search_products'));
    assert.ok(!anon.includes('create_quote'), 'create_quote needs quotes:write and must stay hidden from anonymous callers');
    const keyed = JSON.stringify(await json(await fetch(base + '/.well-known/mcp-server-card.json', { headers: { 'x-api-key': OPERATOR } })));
    assert.ok(keyed.includes('search_products') && keyed.includes('create_quote'));
  });

  await check('webmcp.js registers the tools', async () => {
    const res = await fetch(base + '/webmcp.js');
    const body = await res.text();
    assert.equal(res.status, 200);
    const registered = new Map<string, { execute(args: object): Promise<unknown> }>();
    const modelContext = {
      registerTool(tool: { name: string; execute(args: object): Promise<unknown> }) {
        registered.set(tool.name, tool);
      },
    };
    let calls = 0;
    new Function('document', 'fetch', body)({ modelContext }, (url: string, init: RequestInit) => {
      calls++;
      assert.equal(url, '/mcp');
      const rpc = JSON.parse(String(init.body));
      assert.equal(rpc.method, 'tools/call');
      assert.equal(rpc.params.name, 'search_products');
      assert.deepEqual(rpc.params.arguments, { query: 'salt' });
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { content: [] } });
    });
    assert.ok(!registered.has('create_quote'));
    const search = registered.get('search_products');
    assert.ok(search);
    assert.deepEqual(await search.execute({ query: 'salt' }), { content: [] });
    assert.equal(calls, 1);
  });

  await check('health endpoint reports the site', async () => {
    const body = await json(await fetch(base + '/health'));
    assert.equal(body.ok, true);
    assert.equal(body.name, 'Mentor Kitchen Supply');
  });

  await check('products API serves the catalog', async () => {
    const body = await json(await fetch(base + '/api/products'));
    assert.equal(body.products.length, 12);
  });

  await check('status API summarizes the gateway', async () => {
    const body = await json(await fetch(base + '/api/status'));
    assert.equal(body.tools.length, 6);
    assert.equal(body.oauth, true);
    assert.equal(body.rateLimit.max, 40);
    assert.deepEqual(body.surfaces, { llmsTxt: true, aiCatalog: true, a2a: true, mcp: true });
  });

  await check('chat status reports the server-managed model', async () => {
    const body = await json(await fetch(base + '/api/chat-status'));
    assert.equal(typeof body.smart, 'boolean');
    assert.equal(body.managed, true);
    assert.equal(body.model, 'subq-savant-1.4');
    // The server holds the key in its environment; the browser cannot set one.
    const refused = await post('/api/chat-key', { key: 'nope' });
    assert.equal(refused.status, 409);
  });

  await check('chat streams SSE frames and ends with the final text', async () => {
    const res = await post('/api/chat', { contextId: 'e2e', text: 'Do you have olive oil?' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const frames = (await (await res.text()).split('\n\n').filter(Boolean))
      .map((frame) => JSON.parse(frame.replace(/^data: /, '')));
    const tokens = frames.filter((f) => f.token).map((f) => f.token).join('');
    const last = frames.at(-1);
    assert.equal(last.done, true);
    assert.equal(tokens, last.text);
    assert.match(last.text, /olive oil|Olive/i);
    assert.doesNotMatch(last.text, /Vinegar/);
  });

  await check('quote intent takes precedence over lookup in chat and A2A', async () => {
    const text = 'Can I get a quote?';
    const frames = await sseEvents(await post('/api/chat', { contextId: 'e2e', text }));
    const body = await json(await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text }] } }));
    const reply = body.result.parts[0].text;
    assert.equal(frames.at(-1)?.text, reply);
    assert.match(reply, /Agent Console/);
    assert.doesNotMatch(reply, /Crushed Tomatoes|Black Beans/);
    const consolePage = await fetch(base + '/console.html?tool=create_quote&items=olive-oil%3A2');
    assert.equal(consolePage.status, 200);
    assert.match(await consolePage.text(), /MCP playground/);
  });

  // ── MCP ─────────────────────────────────────────
  let sessionId = '';

  await check('MCP initialize opens a session', async () => {
    const res = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } } });
    sessionId = res.headers.get('mcp-session-id') ?? '';
    const body = await json(res);
    assert.equal(res.status, 200);
    assert.ok(sessionId, 'session id header');
    assert.equal(body.result.serverInfo.name, 'mentor-kitchen');
  });

  await check('MCP tools/list returns all tools', async () => {
    const body = await json(await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, OPERATOR));
    const names = body.result.tools.map((t: any) => t.name);
    assert.equal(names.length, 6);
    for (const name of ['search_products', 'get_product', 'list_categories', 'restock_forecast', 'order_status', 'create_quote']) assert.ok(names.includes(name), name);
  });

  await check('MCP tools/call searches the catalog', async () => {
    const body = await json(await tool('search_products', { query: 'oil' }, OPERATOR));
    assert.match(textOf(body), /Extra Virgin Olive Oil/);
    assert.equal(body.result.structuredContent.products[0].id, 'olive-oil');
  });

  await check('MCP tools/call gets one product', async () => {
    const body = await json(await tool('get_product', { id: 'salt' }, OPERATOR));
    assert.match(textOf(body), /Kosher Salt/);
    assert.equal(body.result.structuredContent.id, 'salt');
    assert.equal(body.result.structuredContent.stock, 24);
  });

  await check('MCP rejects invalid arguments with -32602', async () => {
    const body = await json(await tool('search_products', { maxPrice: 'cheap' }, OPERATOR));
    assert.equal(body.error.code, -32602);
    assert.match(body.error.message, /maxPrice/);
  });

  await check('MCP enforces tool scopes', async () => {
    const body = await json(await tool('create_quote', { items: [{ id: 'salt', qty: 1 }] }, PUBLIC));
    assert.deepEqual(body.error, { code: -32602, message: 'Unknown tool: create_quote' });
  });

  await check('MCP scoped tool works with the operator key', async () => {
    const body = await json(await tool('create_quote', { items: [{ id: 'olive-oil', qty: 2 }] }, OPERATOR));
    assert.match(textOf(body), /^Quote Q-\d+/);
    assert.ok(body.result.structuredContent.total > 0);
  });

  await check('MCP order_status needs orders:read', async () => {
    const denied = await json(await tool('order_status', { orderId: 'ORD-1001' }, PUBLIC));
    assert.deepEqual(denied.error, { code: -32602, message: 'Unknown tool: order_status' });
    const ok = await json(await tool('order_status', { orderId: 'ORD-1001' }, OPERATOR));
    assert.match(textOf(ok), /ORD-1001: shipped/);
  });

  await check('MCP streams progress over SSE', async () => {
    const res = await mcp(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'restock_forecast', arguments: { threshold: 10 }, _meta: { progressToken: 'e2e-progress' } } },
      OPERATOR,
      { accept: 'text/event-stream' },
    );
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const events = await sseEvents(res);
    const progress = events.filter((e) => e?.method === 'notifications/progress');
    assert.ok(progress.length >= 3, `progress events: ${progress.length}`);
    assert.deepEqual(progress.map((e) => e.params.progress), [1, 2, 3]);
    assert.ok(events.some((e) => e?.result?.structuredContent?.lowStock), 'final result');
  });

  await check('MCP resources list and read', async () => {
    const list = await json(await mcp({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, OPERATOR));
    assert.equal(list.result.resources.length, 2);
    const read = await json(await mcp({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'catalog://products.json' } }, OPERATOR));
    const parsed = JSON.parse(read.result.contents[0].text);
    assert.equal(parsed.length, 12);
  });

  await check('MCP prompts list and get', async () => {
    const list = await json(await mcp({ jsonrpc: '2.0', id: 6, method: 'prompts/list' }, OPERATOR));
    assert.equal(list.result.prompts.length, 2);
    const got = await json(await mcp({ jsonrpc: '2.0', id: 7, method: 'prompts/get', params: { name: 'gift_bundle', arguments: { budget: '50' } } }, OPERATOR));
    assert.match(got.result.messages[0].content.text, /\$50/);
  });

  await check('MCP GET stream needs a session and rejects unknown ones', async () => {
    const missing = await fetch(base + '/mcp', { headers: { accept: 'text/event-stream' } });
    assert.equal(missing.status, 400);
    const unknown = await fetch(base + '/mcp', { headers: { accept: 'text/event-stream', 'mcp-session-id': 'nope' } });
    assert.equal(unknown.status, 404);
  });

  await check('MCP DELETE is refused for an anonymous session', async () => {
    const res = await fetch(base + '/mcp', { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
    const after = await fetch(base + '/mcp', { headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId } });
    assert.equal(after.status, 200);
    await after.body?.cancel();
  });

  // ── A2A ─────────────────────────────────────────
  await check('A2A answers a catalog question', async () => {
    const body = await json(await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'Do you have olive oil?' }] } }));
    assert.equal(body.result.kind, 'message');
    assert.match(body.result.parts[0].text, /Extra Virgin Olive Oil/);
  });

  let taskId = '';

  await check('A2A /report returns a persisted task', async () => {
    const body = await json(await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: '/report 12' }] } }));
    taskId = body.result.id;
    assert.equal(body.result.kind, 'task');
    assert.ok(['submitted', 'working', 'completed'].includes(body.result.status.state));
  });

  await check('A2A tasks/get follows the task to completion', async () => {
    let task: any;
    for (let i = 0; i < 40; i++) {
      const body = await json(await a2a('tasks/get', { id: taskId }));
      task = body.result;
      if (task?.status?.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(task.status.state, 'completed');
    assert.ok(Array.isArray(task.artifacts[0].parts[0].data.lowStock));
  });

  await check('A2A tasks/get unknown id is -32001', async () => {
    const body = await json(await a2a('tasks/get', { id: 'no-such-task' }));
    assert.equal(body.error.code, -32001);
  });

  await check('A2A message/stream streams task events to the final state', async () => {
    const res = await a2a('message/stream', { message: { role: 'user', parts: [{ kind: 'text', text: '/report 15' }] } }, PUBLIC, { accept: 'text/event-stream' });
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const events = await sseEvents(res);
    assert.equal(events[0]?.result?.kind, 'task');
    const id = events[0].result.id;
    const artifact = events.find((e) => e?.result?.kind === 'artifact-update')?.result.artifact;
    assert.equal(artifact?.parts[0].data.threshold, 15);
    const finals = events.filter((e) => e?.result?.kind === 'status-update' && e.result.final);
    assert.equal(finals.length, 1, 'one final status update');
    assert.equal(finals[0].result.status.state, 'completed');
    assert.equal(finals[0], events.at(-1));
    assert.equal(finals[0].result.status.message.parts[0].text, 'Report ready.');
    const stored = (await json(await a2a('tasks/get', { id }, PUBLIC))).result;
    assert.equal(stored.status.state, 'completed');
    assert.deepEqual(stored.artifacts, [artifact]);
    for (const key of [OPERATOR, undefined]) {
      assert.equal((await json(await a2a('tasks/get', { id }, key))).error.code, -32001);
    }
  });

  await check('A2A tasks/cancel cancels a working task and refuses a finished one', async () => {
    const started = await json(await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: '/report 30' }] } }));
    const id = started.result.id;
    const canceled = await json(await a2a('tasks/cancel', { id }));
    assert.equal(canceled.result.status.state, 'canceled');
    const finished = await json(await a2a('tasks/cancel', { id: taskId }));
    assert.equal(finished.error.code, -32002);
  });

  await check('A2A rejects a bad key with 401', async () => {
    const res = await a2a('message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } }, 'not-a-key');
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata/);
    await res.text();
  });

  // ── OAuth 2.1 ──────────────────────────────────
  await check('OAuth metadata documents are served', async () => {
    const as = await json(await fetch(base + '/.well-known/oauth-authorization-server'));
    assert.ok(as.token_endpoint.endsWith('/oauth/token'));
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    const pr = await json(await fetch(base + '/.well-known/oauth-protected-resource'));
    assert.deepEqual(pr.authorization_servers, [pr.resource]);
  });

  await check('OAuth full PKCE flow runs end to end', async () => {
    const res = await fetch(base + '/api/oauth-demo', { method: 'POST' });
    const body = await res.json();
    assert.equal(res.status, 200);
    const bad = body.steps.filter((s: any) => !s.ok);
    assert.equal(bad.length, 0, `failed steps: ${bad.map((s: any) => s.title).join(', ')}`);
    assert.equal(body.steps.length, 6);
  });

  // ── Orders (the shop itself) ───────────────────
  await check('placing an order decrements stock', async () => {
    const placed = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'e2e@example.com', items: [{ id: 'salt', qty: 2 }] }),
    });
    const body = await json(placed);
    assert.equal(placed.status, 201);
    assert.equal(body.order.total, 9.98);
    const mine = await json(await fetch(base + `/api/orders?id=${encodeURIComponent(body.order.id)}&email=e2e%40example.com`));
    assert.equal(mine.order.id, body.order.id);
    assert.equal(mine.order.email, undefined, 'the lookup must not echo the email');
    const salt = await json(await tool('get_product', { id: 'salt' }, OPERATOR));
    assert.equal(salt.result.structuredContent.stock, 22);
  });

  await check('an over-stock order is refused', async () => {
    const res = await fetch(base + '/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'e2e@example.com', items: [{ id: 'board', qty: 99 }] }),
    });
    assert.equal(res.status, 409);
    const body = await json(res);
    assert.match(body.error, /Only 6/);
  });

  // ── CORS, audit ───────────────────────────────
  await check('CORS preflight answers with the protocol headers', async () => {
    const res = await fetch(base + '/mcp', { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /mcp-session-id/);
    assert.match(res.headers.get('access-control-allow-methods') ?? '', /POST/);
  });

  await check('audit trail records requests, tool calls and A2A messages', async () => {
    const body = await json(await fetch(base + '/api/audit'));
    const types = new Set(body.events.map((e: any) => e.type));
    for (const type of ['request', 'tool_call', 'a2a_message']) assert.ok(types.has(type), type);
    assert.ok(body.events.some((e: any) => e.tool === 'search_products'));
    assert.ok(body.events.every((e: any) => !('authorization' in e) && !('key' in e)), 'no credentials in audit events');
  });

  // ── Rate limits (last: it trips the bucket) ────
  await check('rate limit answers 429 with retry-after after the burst', async () => {
    let limited = false;
    for (let i = 0; i < 50; i++) {
      const res = await fetch(base + '/llms.txt');
      await res.text();
      if (res.status === 429) {
        limited = true;
        assert.ok(Number(res.headers.get('retry-after')) > 0);
        assert.equal(res.headers.get('x-ratelimit-limit'), '40');
        break;
      }
      assert.equal(res.status, 200);
    }
    assert.ok(limited, 'expected at least one 429');
    const health = await fetch(base + '/health');
    await health.text();
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-ratelimit-limit'), null);
  });
}

try {
  await main();
} finally {
  server.kill();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('failed: ' + failures.join('; '));
  process.exit(1);
}
