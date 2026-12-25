// Agent Console for the agentgate showcase.
// The Node showcase sends HTTP requests. Pages runs the gateway in this tab.

const KEYS = { none: null, public: 'shop-public-key', operator: 'shop-operator-key' };
const $ = (id) => document.getElementById(id);
const key = () => KEYS[$('keySelect').value];
const browserDemo = document.body.hasAttribute('data-browser-demo');

const pretty = (value) => {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};

function show(id, value, ok) {
  const node = $(id);
  node.textContent = pretty(value);
  node.classList.toggle('ok', ok === true);
  node.classList.toggle('bad', ok === false);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const child of children) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

// ── Transport helpers ─────────────────────────────────

async function readSse(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (data) onEvent(data);
    }
  }
}

const agentHeaders = (extra = {}) => {
  const headers = { 'content-type': 'application/json', ...extra };
  if (key()) headers['x-api-key'] = key();
  return headers;
};

async function mcpCall(method, params = {}, { stream = false } = {}) {
  const headers = agentHeaders({ accept: stream ? 'text/event-stream' : 'application/json' });
  const body = { jsonrpc: '2.0', id: crypto.randomUUID(), method, params };
  if (stream) body.params = { ...params, _meta: { progressToken: `console-${Date.now()}` } };
  const res = await fetch('/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
  if (stream) {
    const events = [];
    await readSse(res, (data) => events.push(JSON.parse(data)));
    return { status: res.status, events };
  }
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function a2aCall(method, params = {}, { stream = false } = {}) {
  const headers = agentHeaders({ accept: stream ? 'text/event-stream' : 'application/json' });
  const res = await fetch('/a2a', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }) });
  if (stream) {
    const events = [];
    await readSse(res, (data) => events.push(JSON.parse(data)));
    return { status: res.status, events };
  }
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

// ── Overview ─────────────────────────────────────────

let status = null;

async function loadStatus() {
  status = await (await fetch('/api/status')).json();
  const stats = $('stats');
  stats.replaceChildren();
  const tiles = [
    ['Products', status.products],
    ['MCP tools', status.tools.length],
    ['A2A skills', status.skills.length],
    ['Resources', status.resources.length],
    ['Prompts', status.prompts.length],
    ['Open MCP sessions', status.mcpSessions],
    ['Rate limit', status.rateLimit ? `${status.rateLimit.max}/${status.rateLimit.windowMs / 1000}s` : 'off'],
  ];
  for (const [k, v] of tiles) stats.append(el('div', { class: 'stat' }, el('div', { class: 'k' }, k), el('div', { class: 'v' }, String(v))));

  const kv = $('overviewKv');
  kv.replaceChildren();
  const rows = [
    ['Site', status.site.name],
    browserDemo ? ['Gateway', 'In this browser tab'] : ['MCP endpoint', new URL('/mcp', status.site.url).href],
    ['basePath', status.basePath],
    ['Surfaces', Object.entries(status.surfaces).map(([k, on]) => `${k}:${on ? 'on' : 'off'}`).join('  ')],
    ['API keys', status.keys.map((k) => `${k.name} [${(k.scopes ?? []).join(' ')}]`).join('  |  ')],
    ['OAuth 2.1', status.oauth ? 'authorization server enabled' : 'off'],
    ['Tools', status.tools.map((t) => t.name).join(', ')],
  ];
  for (const [k, v] of rows) kv.append(el('dt', {}, k), el('dd', {}, v));

  const select = $('toolSelect');
  select.replaceChildren();
  for (const tool of status.tools) select.append(el('option', { value: tool.name }, `${tool.name}${tool.scopes.length ? ` (needs ${tool.scopes.join(' ')})` : ''}`));
  const params = new URLSearchParams(location.search);
  if (params.get('tool') === 'create_quote' && status.tools.some(tool => tool.name === 'create_quote')) {
    await prepareQuote(params.get('items'));
  } else fillToolArgs();
  select.addEventListener('change', fillToolArgs);

  const resourceRow = $('resourceRow');
  resourceRow.replaceChildren();
  for (const resource of status.resources) {
    resourceRow.append(el('button', { class: 'btn ghost small', onclick: () => readResource(resource.uri) }, resource.uri));
  }
  const promptRow = $('promptRow');
  promptRow.replaceChildren();
  for (const prompt of status.prompts) {
    promptRow.append(el('button', { class: 'btn ghost small', onclick: () => getPrompt(prompt.name) }, prompt.name));
  }

  const docs = [
    ['/llms.txt', 'markdown map for LLMs'],
    ['/.well-known/ai-catalog.json', 'AI Catalog of agent artifacts'],
    ['/.well-known/agent-card.json', 'A2A agent card'],
    ['/.well-known/mcp-server-card.json', 'MCP server card'],
    ['/.well-known/oauth-authorization-server', 'OAuth 2.1 server metadata'],
    ['/.well-known/oauth-protected-resource', 'OAuth resource metadata'],
    ['/webmcp.js', 'WebMCP browser script'],
    ['/health', 'liveness'],
  ];
  const list = $('discoveryList');
  list.replaceChildren();
  const selected = params.get('document');
  for (const [path, what] of docs) {
    if (selected && '/' + selected === path) void viewDoc(path);
    list.append(el('div', { class: 'discovery-item' },
      el('span', { class: 'path' }, path),
      el('span', { class: 'what' }, what),
      el('button', { class: 'btn ghost small', onclick: () => viewDoc(path) }, 'View'),
    ));
  }
  if (location.hash === '#mcp' || location.hash === '#discovery') {
    const target = document.querySelector('.console-nav a[href="' + location.hash + '"]');
    document.querySelector('.console-nav .active')?.classList.remove('active');
    target.classList.add('active');
    $(location.hash.slice(1)).scrollIntoView({ behavior: 'instant' });
  }
}

async function viewDoc(path) {
  const res = await fetch(path);
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  let value = text;
  if (type.includes('json')) { try { value = JSON.parse(text); } catch { /* keep text */ } }
  show('discoveryOut', value, res.ok);
}

// ── MCP ─────────────────────────────────────────────

const ARG_EXAMPLES = {
  search_products: { query: 'oil', maxPrice: 15 },
  get_product: { id: 'salt' },
  list_categories: {},
  restock_forecast: { threshold: 10 },
  order_status: { orderId: 'ORD-1001' },
  create_quote: { items: [{ id: 'olive-oil', qty: 2 }, { id: 'salt', qty: 1 }] },
};

function fillToolArgs() {
  $('toolRun').disabled = false;
  $('quoteReview').hidden = true;
  $('toolArgs').value = JSON.stringify(ARG_EXAMPLES[$('toolSelect').value] ?? {}, null, 2);
  $('toolArgs').rows = 3;
  show('toolOut', 'tools/call output appears here.');
}

// A shop link can prefill an editable quote. It never selects an identity
// or runs a tool. Discard the whole draft if any entry is unrecognized.
async function prepareQuote(raw) {
  const select = $('toolSelect');
  const args = $('toolArgs');
  select.value = 'create_quote';
  select.disabled = $('toolRun').disabled = true;
  $('quoteReview').hidden = false;
  const summary = $('quoteItems');
  summary.textContent = 'Loading the catalog…';
  try {
    const { products } = await (await fetch('/api/products')).json();
    const catalog = new Map(products.map(product => [product.id, product.name]));
    function describe(items) {
      if (!Array.isArray(items) || !items.length || items.length > catalog.size) return '';
      const seen = new Set();
      const lines = [];
      for (const item of items) {
        if (!item || !catalog.has(item.id) || seen.has(item.id) ||
            !Number.isInteger(item.qty) || item.qty < 1 || item.qty > 9999) return '';
        seen.add(item.id);
        lines.push(item.qty + ' × ' + catalog.get(item.id));
      }
      return lines.join(' · ');
    }
    const draft = raw && raw.length <= 1000 ? raw.split(',').map(line => {
      const match = /^([a-z0-9-]+):([1-9][0-9]{0,3})$/.exec(line);
      return match && { id: match[1], qty: Number(match[2]) };
    }) : [];
    const items = describe(draft) ? draft : [];
    args.value = JSON.stringify({ items }, null, 2);
    args.rows = Math.min(14, Math.max(4, args.value.split('\n').length));
    function update() {
      if ($('quoteReview').hidden) return;
      let description = '';
      try { description = describe(JSON.parse(args.value).items); } catch { /* mid-edit */ }
      summary.textContent = description || 'Add a catalog item to the list, for example {"id":"olive-oil","qty":2}. Use each ID once and whole quantities from 1 to 9999.';
      $('toolRun').disabled = !description;
    }
    args.addEventListener('input', update);
    update();
    show('toolOut', 'Waiting for you to call create_quote.');
  } catch {
    args.value = '';
    summary.textContent = 'The catalog could not load. Return to the shop and try again.';
  } finally {
    select.disabled = false;
  }
}

$('toolRun').addEventListener('click', async () => {
  let args;
  try { args = JSON.parse($('toolArgs').value || '{}'); } catch { show('toolOut', 'Arguments must be valid JSON.', false); return; }
  const stream = $('streamProgress').checked;
  show('toolOut', stream ? 'streaming...' : 'calling...');
  try {
    const result = await mcpCall('tools/call', { name: $('toolSelect').value, arguments: args }, { stream });
    if (stream) {
      show('toolOut', result.events.map((event) => event.method === 'notifications/progress'
        ? `progress ${event.params.progress}/${event.params.total ?? '?'} ${event.params.message ?? ''}`
        : pretty(event.result ?? event.error)).join('\n\n'), result.events.some((e) => e.result));
    } else {
      const payload = result.body?.result ?? result.body;
      show('toolOut', payload, !result.body?.error && !payload?.isError && result.status === 200);
    }
  } catch (err) { show('toolOut', String(err), false); }
});

async function readResource(uri) {
  const result = await mcpCall('resources/read', { uri });
  show('resourceOut', result.body?.result ?? result.body, !result.body?.error);
}

async function getPrompt(name) {
  const args = name === 'gift_bundle' ? { budget: '50' } : { threshold: '10' };
  const result = await mcpCall('prompts/get', { name, arguments: args });
  show('promptOut', result.body?.result ?? result.body, !result.body?.error);
}

// ── A2A ─────────────────────────────────────────────

function a2aEvent(kind, text) {
  const log = $('a2aLog');
  log.prepend(el('div', { class: 'event' },
    el('span', { class: 't' }, new Date().toLocaleTimeString()),
    el('span', { class: 'tag ' + kind }, kind),
    el('span', {}, text),
  ));
  while (log.children.length > 80) log.lastChild.remove();
}

const message = (text) => ({ role: 'user', parts: [{ kind: 'text', text }] });

$('a2aSend').addEventListener('click', async () => {
  const result = await a2aCall('message/send', { message: message($('a2aInput').value) });
  const reply = result.body?.result;
  if (reply?.kind === 'task') $('taskId').value = reply.id;
  a2aEvent('a2a', reply ? (reply.kind === 'task' ? `task ${reply.id} ${reply.status.state}` : 'message reply') : `error ${result.body?.error?.message}`);
  show('a2aOut', result.body, !result.body?.error);
});

$('a2aSendTask').addEventListener('click', async () => {
  const result = await a2aCall('message/send', { message: message('/report 12') });
  const task = result.body?.result;
  if (task?.id) $('taskId').value = task.id;
  a2aEvent('a2a', task?.kind === 'task' ? `task ${task.id} ${task.status.state}` : 'no task returned');
  show('a2aOut', result.body, !result.body?.error);
});

$('a2aStream').addEventListener('click', async () => {
  const log = $('a2aLog');
  log.replaceChildren();
  show('a2aOut', 'streaming...');
  const result = await a2aCall('message/stream', { message: message('/report 12') }, { stream: true });
  const lines = [];
  for (const event of result.events) {
    const value = event.result;
    if (!value) { a2aEvent('a2a', `error ${event.error?.message}`); continue; }
    if (value.kind === 'task') { $('taskId').value = value.id; a2aEvent('a2a', `task ${value.id} ${value.status.state}`); }
    else if (value.kind === 'status-update') a2aEvent('a2a', `${value.status.state} ${value.status.message?.parts?.[0]?.text ?? ''}${value.final ? ' (final)' : ''}`);
    else if (value.kind === 'artifact-update') a2aEvent('a2a', `Artifact received: ${value.artifact.name}`);
    lines.push(pretty(value));
  }
  show('a2aOut', lines.join('\n\n---\n\n'), true);
});

$('a2aGet').addEventListener('click', async () => {
  const result = await a2aCall('tasks/get', { id: $('taskId').value.trim() });
  a2aEvent('a2a', result.body?.error ? `tasks/get error ${result.body.error.code}` : `tasks/get ${result.body?.result?.status?.state}`);
  show('a2aOut', result.body, !result.body?.error);
});

$('a2aCancel').addEventListener('click', async () => {
  const result = await a2aCall('tasks/cancel', { id: $('taskId').value.trim() });
  a2aEvent('a2a', result.body?.error ? `cancel error ${result.body.error.code}` : `canceled`);
  show('a2aOut', result.body, !result.body?.error);
});

// ── OAuth ───────────────────────────────────────────

$('oauthRun').addEventListener('click', async () => {
  const steps = $('oauthSteps');
  steps.replaceChildren(el('div', { class: 'note' }, 'Running...'));
  const res = await fetch('/api/oauth-demo', { method: 'POST' });
  const body = await res.json();
  steps.replaceChildren();
  for (const step of body.steps ?? []) {
    steps.append(el('div', { class: 'step' },
      el('span', { class: 'mark ' + (step.ok ? 'ok' : 'bad') }, step.ok ? '\u2713' : '\u2717'),
      el('span', { class: 'title' }, step.title),
      el('span', { class: 'detail' }, step.detail),
    ));
  }
});

// ── Rate limits ────────────────────────────────────

$('hammer').addEventListener('click', async () => {
  const button = $('hammer');
  button.disabled = true;
  let ok = 0, limited = 0;
  let last = null;
  for (let i = 0; i < 50; i++) {
    // Alternate surfaces: one fixed-window bucket covers MCP and A2A alike.
    const onA2A = i % 2 === 1;
    const res = await fetch(onA2A ? '/a2a' : '/mcp', {
      method: 'POST',
      headers: agentHeaders(),
      body: onA2A
        ? JSON.stringify({ jsonrpc: '2.0', id: `hammer-${i}`, method: 'tasks/get', params: { id: 'no-such-task' } })
        : JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' }),
    });
    last = res;
    if (res.status === 429) limited++; else ok++;
    await res.arrayBuffer();
  }
  button.disabled = false;
  const limit = Number(last.headers.get('x-ratelimit-limit') ?? 0);
  const remaining = Number(last.headers.get('x-ratelimit-remaining') ?? 0);
  $('limitNote').textContent = `limit ${limit} per window, ${remaining} remaining now`;
  $('meterFill').style.width = limit ? `${Math.max(0, (remaining / limit) * 100)}%` : '0%';
  show('limitOut', `50 requests (25 MCP + 25 A2A): ${ok} answered, ${limited} rate-limited (429).\nlast headers: limit=${limit} remaining=${remaining} retry-after=${last.headers.get('retry-after') ?? '-'}\n\nWait for the window to reset before hammering again - MCP, A2A and the chat share one bucket.`, limited > 0);
});

// ── Audit trail ────────────────────────────────────

let auditSource = null;
let auditPaused = false;

function auditLine(event) {
  if (auditPaused) return;
  const log = $('auditLog');
  const tag = event.type === 'a2a_message' ? 'a2a' : event.type === 'tool_call' ? 'tool' : 'http';
  const detail = event.type === 'request'
    ? `${event.method} ${event.path} -> ${event.status} (${event.durationMs}ms)`
    : event.type === 'tool_call'
      ? `${event.tool} ${event.ok ? 'ok' : 'failed'}`
      : `message ${event.ok ? 'ok' : 'failed'}`;
  log.prepend(el('div', { class: 'event' },
    el('span', { class: 't' }, new Date(event.ts).toLocaleTimeString()),
    el('span', { class: 'tag ' + tag + (event.ok === false || (event.status ?? 0) >= 400 ? ' err' : '') }, tag),
    el('span', {}, detail),
  ));
  while (log.children.length > 120) log.lastChild.remove();
}

function connectAudit() {
  auditSource = new EventSource('/api/audit/stream');
  $('auditState').textContent = 'listening...';
  auditSource.onmessage = (event) => auditLine(JSON.parse(event.data));
  auditSource.onerror = () => { $('auditState').textContent = 'reconnecting...'; };
}

$('auditPause').addEventListener('click', () => {
  auditPaused = !auditPaused;
  $('auditPause').textContent = auditPaused ? 'Resume' : 'Pause';
  $('auditState').textContent = auditPaused ? 'paused (events still arrive at the server)' : 'listening...';
});
$('auditClear').addEventListener('click', () => $('auditLog').replaceChildren());

// ── Nav ─────────────────────────────────────────────

for (const link of document.querySelectorAll('.console-nav a[href^="#"]')) {
  link.addEventListener('click', () => {
    for (const other of document.querySelectorAll('.console-nav a')) other.classList.remove('active');
    link.classList.add('active');
  });
}

// ── Boot ────────────────────────────────────────────

loadStatus().then(connectAudit);
