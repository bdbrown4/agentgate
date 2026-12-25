// The playground dispatches Request objects in memory. The site URL supplies
// discovery metadata only. No user-supplied code is compiled or evaluated.
export const defaults = {
  name: 'Summit Supply', url: 'https://summit.example',
  tool: 'search_products', guides: true, structured: true,
};

const products = [
  { id: 'mug', name: 'Enamel mug', priceCents: 1800, stock: 12, description: 'A 12 oz steel mug with a cobalt rim.', image: '/images/mug.jpg' },
  { id: 'lamp', name: 'Camp lamp', priceCents: 4500, stock: 7, description: 'A rechargeable lamp with three brightness settings.', image: '/images/lamp.jpg' },
  { id: 'bag', name: 'Day bag', priceCents: 6200, stock: 4, description: 'An 18 L canvas pack with a roll top and an internal pocket.', image: '/images/bag.jpg' },
];

const pretty = value => JSON.stringify(value, null, 2);
const indent = (text, n) => text.split('\n').join('\n' + ' '.repeat(n));

export function settings(input) {
  const name = input.name.trim();
  if (!name || name.length > 60 || /[\p{Cc}<>]/u.test(name)) throw Error('Enter a plain site name with 1 to 60 characters.');
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(input.url) || !URL.canParse(input.url)) {
    throw Error('Use an HTTPS origin such as https://shop.example without a path, credentials or query.');
  }
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(input.tool)) throw Error('Start the tool name with a lowercase letter. Use only lowercase letters, numbers and underscores.');
  return { name, url: new URL(input.url).origin, tool: input.tool, guides: !!input.guides, structured: !!input.structured };
}

export function buildGateway(sdk, input = defaults) {
  const { name, url, tool, guides, structured } = settings(input);
  const options = {
    site: { name, url, description: 'Browse public products and prices in USD.' },
    guides: { llmsTxt: guides, agentsMarkdown: guides, agents: guides },
    webMcp: { credentials: 'omit', result: structured ? 'structured' : 'raw' },
  };
  const searchTool = {
    name: tool, description: 'Find products by name. Prices are in US cents.',
    public: true,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', maxLength: 80 } },
    },
    outputSchema: {
      type: 'object', required: ['products'], additionalProperties: false,
      properties: {
        products: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            required: ['id', 'name', 'priceCents', 'stock', 'description', 'image'],
            properties: {
              id: { type: 'string' }, name: { type: 'string' },
              priceCents: { type: 'integer' }, stock: { type: 'integer' },
              description: { type: 'string', 'x-agentgate-compact': 'omit' },
              image: { type: 'string', 'x-agentgate-compact': 'omit' },
            },
          },
        },
      },
    },
  };
  const skill = {
    id: 'catalog', name: 'Catalog search', description: 'Send a product name to check stock and prices.',
    tags: ['catalog'], examples: ['mug', 'lamp', 'bag'],
  };

  // These ordinary methods are also printed in the TypeScript export. Keep
  // them self-contained so the public example executes the same logic.
  const { a2aReplyParts, createAgentGateway } = sdk;
  function search(query = '') {
    const term = query.trim().toLowerCase();
    return { products: products.filter(p => p.name.toLowerCase().includes(term)) };
  }
  const methods = {
    handler({ query }) {
      const result = search(query);
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
    onMessage(message, { acceptedOutputModes }) {
      const text = message.parts[0]?.text;
      const result = typeof text === 'string' && text.trim()
        ? search(text) : 'Send a product name, such as mug.';
      return {
        kind: 'message', role: 'agent', messageId: crypto.randomUUID(),
        parts: a2aReplyParts(result, acceptedOutputModes),
      };
    },
  };
  const gateway = createAgentGateway({
    ...options,
    mcp: { tools: [{ ...searchTool, handler: methods.handler }] },
    a2a: { public: true, skills: [skill], onMessage: methods.onMessage },
  });
  const properties = (data, level) => Object.entries(data).map(([key, value]) =>
    `${' '.repeat(level)}${key}: ${indent(pretty(value), level)},`).join('\n');
  const source = `import { a2aReplyParts, createAgentGateway } from '@bdbrown4/agentgate';

// Use only public catalog data in this example.
const products = ${pretty(products)};

${String(search).replaceAll('\n  ', '\n')}

export const gateway = createAgentGateway({
${properties(options, 2)}
  mcp: {
    tools: [{
${properties(searchTool, 6)}
      ${indent(String(methods.handler), 2)},
    }],
  },
  a2a: {
    public: true,
    skills: [${indent(pretty(skill), 4)}],
    ${methods.onMessage},
  },
});`;
  return { gateway, source };
}

const call = (name, query, responseMode) => ({
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { query, responseMode } },
});
const version = '2026-07-28';
const protocol = 'io.modelcontextprotocol/protocolVersion';
const message = (type, modern = false) => ({
  jsonrpc: '2.0', id: 1, method: modern ? 'SendMessage' : 'message/send',
  params: {
    message: {
      messageId: 'lookup-1',
      ...(modern ? { role: 'ROLE_USER', parts: [{ text: 'mug' }] }
        : { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'mug' }] }),
    },
    ...(type && { configuration: { acceptedOutputModes: [type] } }),
  },
});

export function presets({ tool, guides } = defaults) {
  return {
    mcp: [
      ['Search products', call(tool, 'mug', 'compact')],
      ['Full product details', call(tool, 'mug', 'full')],
      ['List tools', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
      ['Discover server', { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: {
        [protocol]: version, 'io.modelcontextprotocol/clientCapabilities': {},
      } } }],
      ['Initialize session', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'playground', version: '1.0' },
      } }],
      ['Invalid argument', call(tool, 42, 'compact')],
    ],
    a2a: [
      ['JSON only', message('application/json')],
      ['Text only', message('text/plain')],
      ['Text and data', message()],
      ['A2A 1.0 JSON', message('application/json', true)],
    ],
    discovery: [
      ['AI catalog', '/.well-known/ai-catalog.json'],
      ['Connection card', '/mcp/server-card'],
      ['MCP tool card', '/.well-known/mcp-server-card.json'],
      ['A2A agent card', '/.well-known/agent-card.json'],
      ['Agent index', '/llms.txt'],
      ...(guides ? [['Markdown guide', '/agents.md']] : []),
      ['WebMCP script', '/webmcp.js'],
    ],
    compare: [['All products', ''], ['Enamel mug', 'mug'], ['Camp lamp', 'lamp'], ['Day bag', 'bag']],
  };
}

// Restrict the editor to the two local JSON-RPC paths and the methods used
// by this page. No arbitrary URLs, notification streams or request batches.
export async function execute(gateway, mode, input) {
  const headers = new Headers();
  const init = { headers };
  let path;
  if (mode === 'discovery') {
    if (!presets().discovery.some(([, route]) => route === input)) throw Error('Choose one of the discovery documents.');
    path = input;
  } else {
    const methods = mode === 'mcp' ? ['tools/list', 'tools/call', 'server/discover', 'initialize']
      : mode === 'a2a' ? ['message/send', 'SendMessage'] : [];
    if (!methods.includes(input?.method)) throw Error(`Choose a different example or use ${methods.join(', ')}.`);
    path = '/' + mode;
    init.method = 'POST';
    init.body = JSON.stringify(input);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', mode === 'mcp' ? 'application/json, text/event-stream' : 'application/json');
    if (input.method === 'SendMessage') headers.set('A2A-Version', '1.0');
    if (mode === 'mcp' && (input.method === 'server/discover' || input.params?._meta?.[protocol] === version)) {
      headers.set('Mcp-Method', input.method);
      headers.set('MCP-Protocol-Version', version);
      if (input.method === 'tools/call' && typeof input.params?.name === 'string') {
        headers.set('Mcp-Name', encodeURIComponent(input.params.name));
      }
    }
  }
  const request = new Request(gateway.absolutePath(path), init);
  const response = await gateway.handle(request);
  const raw = await response.text();
  const json = raw && /json/i.test(response.headers.get('content-type') ?? '') ? JSON.parse(raw) : undefined;
  return { request, response, raw, json };
}

export async function compare(sdk, gateway, name, query) {
  return Promise.all(['full', 'compact'].map(async mode => {
    const { response, json } = await execute(gateway, 'mcp', call(name, query, mode));
    if (!response.ok || !json?.result || json.error || json.result.isError) throw Error('The gateway did not return catalog data.');
    return { mode, result: json.result, ...sdk.analyzeToolResult(json.result) };
  }));
}

const views = {
  mcp: ['Request', 'JSON', 'Response', 'MCP guide', '../docs/mcp/',
    'Search for mug, lamp or bag. Try an empty query for all three products. Expand Headers for transport details.'],
  a2a: ['Request', 'JSON', 'Response', 'A2A guide', '../docs/a2a/',
    'The first text part is a product name. Change acceptedOutputModes to see how the agent formats the reply. Each example uses the corresponding A2A transport headers.'],
  discovery: ['Documents', '', 'Preview', 'Discovery guide', '../docs/discovery/',
    'The connection card identifies an endpoint. The tool card lists tools available to this caller. Change the site in Configure to see those URLs update.'],
  compare: ['Response size', 'UTF-8', 'Returned products', 'Catalog example', '../examples/catalog/',
    'Both runs include the compatibility text copy. Marked fields disappear only in compact mode. The preview shows structured data. Estimates use four UTF-8 bytes per token.'],
  config: ['Gateway settings', '', 'gateway.ts', 'Mount the gateway', '../docs/quickstart/',
    'Valid edits apply to all tabs. The origin supplies metadata only. Copy this TypeScript module into your project and mount gateway.handle to serve real requests.'],
};

function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

// Keep even untrusted strings in text nodes. Highlight the readable preview
// without changing the copied JSON or running the generated source.
function print(code, value) {
  const part = document.createDocumentFragment();
  let previous = 0;
  for (const token of value.matchAll(/"(?:[^"\\\n]|\\.)*"|\b(?:true|false|null|import|from|const|return|export|function|\d+(?:\.\d+)?)\b/g)) {
    part.append(value.slice(previous, token.index));
    previous = token.index + token[0].length;
    const cls = token[0][0] !== '"' ? 'pg-literal' : value[previous] === ':' ? 'pg-key' : 'pg-string';
    part.append(element('span', token[0], cls));
  }
  part.append(value.slice(previous));
  code.replaceChildren(part);
}

function showMetrics(container, [full, compact]) {
  container.replaceChildren();
  for (const item of [full, compact]) {
    const label = element('h3', item === full ? 'Full' : 'Compact');
    label.append(element('span', item.bytes.toLocaleString() + ' bytes'));
    const bar = element('div');
    const fill = element('i', undefined, 'pg-' + item.mode);
    fill.style.width = (item.bytes / Math.max(full.bytes, compact.bytes)) * 100 + '%';
    bar.append(fill);
    container.append(label, bar, element('p', 'About ' + item.estimatedTokens.toLocaleString() + ' tokens'));
  }
  const saved = full.bytes - compact.bytes;
  container.append(element('strong', (100 * saved / full.bytes).toFixed(1) + '% smaller'),
    element('p', saved.toLocaleString() + ' bytes saved by dropping descriptions and image paths.'));
}

function mount(root, sdk) {
  const byId = id => root.querySelector('#pg-' + id);
  const tabs = [...root.querySelectorAll('[role=tab]')];
  const input = byId('input');
  const code = byId('code');
  const copyInput = root.querySelector('[data-pg-copy=pg-input]');
  const copyOutput = root.querySelector('[data-pg-copy=pg-code]');
  const picker = byId('preset');
  const form = byId('form');
  const toggle = byId('details-toggle');
  const docs = byId('docs');
  const examples = { mcp: 0, a2a: 0, discovery: 0, compare: 0 };
  const drafts = new Map();
  let config = defaults;
  let mode;
  let sequence = 0;
  const example = () => presets(config)[mode]?.[examples[mode]];
  const key = () => mode + examples[mode];
  const isRPC = () => mode === 'mcp' || mode === 'a2a';
  const status = (message, state) => {
    byId('status').textContent = message;
    if (state) byId('status').dataset.status = state;
    else delete byId('status').dataset.status;
  };
  const showHeaders = open => {
    toggle.setAttribute('aria-expanded', String(open));
    byId('headers').hidden = !open;
  };
  const lines = () => {
    byId('lines').textContent = input.value.split('\n').map((_, i) => i + 1).join('\n');
    byId('lines').scrollTop = input.scrollTop;
  };
  const fillForm = () => {
    for (const [name, value] of Object.entries(config)) {
      form.elements.namedItem(name)[typeof value === 'boolean' ? 'checked' : 'value'] = value;
    }
  };
  const output = (value, footer, error = false) => {
    code.parentElement.classList.toggle('pg-error', error);
    print(code, value);
    code.parentElement.scrollTop = 0;
    copyOutput.hidden = error;
    byId('right-foot').textContent = footer;
  };

  async function run(explicit = false) {
    const ticket = ++sequence;
    const { gateway, source } = buildGateway(sdk, config);
    showHeaders(false);
    toggle.hidden = true;
    byId('run').disabled = true;
    status('Running…');
    try {
      if (mode === 'config') {
        output(source, 'Public, read-only tools and sample data');
        status('TypeScript', 'ok');
        return;
      } else if (mode === 'compare') {
        const results = await compare(sdk, gateway, config.tool, example()[1]);
        if (ticket !== sequence) return;
        showMetrics(byId('stats'), results);
        output(pretty(Object.fromEntries(results.map(r => [r.mode, r.result.structuredContent]))),
          'structuredContent from both runs');
        status('2 calls', 'ok');
      } else {
        const value = isRPC() ? JSON.parse(input.value) : example()[1];
        const { request, response, raw, json } = await execute(gateway, mode, value);
        if (ticket !== sequence) return;
        const error = !response.ok || json?.error || json?.result?.isError;
        const bytes = new TextEncoder().encode(raw).length;
        const media = response.headers.get('content-type')?.split(';')[0] ?? 'Empty';
        output(json === undefined ? raw || '(empty response)' : pretty(json), `${media} · ${bytes.toLocaleString()} bytes`);
        const reason = json?.error ? 'RPC error' : json?.result?.isError ? 'Tool error' : response.ok ? 'OK' : 'Error';
        status(`${response.status} ${reason}`, error ? 'error' : 'ok');
        const headers = ({ headers }) => [...headers].map(([name, value]) => name + ': ' + value).join('\n') || 'None';
        byId('request-headers').textContent = headers(request);
        byId('response-headers').textContent = headers(response);
        toggle.hidden = false;
        if (error || !raw || (isRPC() && !json?.result)) return;
      }
      // Initial examples, preset changes and resets also call run(). A comparison
      // counts as a single deliberate action, even though it executes twice.
      if (explicit) root.dispatchEvent(new Event('agentgate:playground-run'));
    } catch (err) {
      if (ticket !== sequence) return;
      status(err instanceof SyntaxError ? 'Invalid JSON' : 'Check request', 'error');
      output(err.message, 'Edit the request or reset the example.', true);
    } finally {
      if (ticket === sequence) byId('run').disabled = false;
    }
  }

  function pick(index) {
    if (mode !== 'config') examples[mode] = index;
    const selected = example()?.[1];
    if (isRPC()) {
      input.value = drafts.get(key()) ?? pretty(selected);
      input.scrollTop = input.scrollLeft = 0;
      lines();
    }
    if (mode === 'discovery') {
      for (const [i, button] of [...docs.children].entries()) button.setAttribute('aria-pressed', String(i === index));
    }
    byId('path').textContent = mode === 'discovery' ? selected
      : mode === 'compare' ? '/mcp × 2' : mode === 'config' ? 'createAgentGateway' : '/' + mode;
    run();
  }

  function switchTo(id) {
    mode = tabs.find(tab => tab.id === id)?.id ?? 'mcp';
    for (const tab of tabs) {
      tab.tabIndex = tab.id === mode ? 0 : -1;
      tab.setAttribute('aria-selected', String(tab.id === mode));
    }
    byId('panel').setAttribute('aria-labelledby', mode);
    const [left, meta, right, link, path, note] = views[mode];
    byId('left-label').textContent = left;
    byId('left-meta').textContent = meta;
    byId('right-label').textContent = right;
    byId('note').textContent = note;
    byId('guide').textContent = link;
    byId('guide').href = path;
    const compareMode = mode === 'compare';
    const configure = mode === 'config';
    const discovery = mode === 'discovery';
    byId('choice').hidden = discovery || configure;
    byId('method').textContent = discovery ? 'GET' : configure ? 'SDK' : 'POST';
    byId('label').textContent = compareMode ? 'Search' : 'Example';
    byId('run').hidden = configure;
    byId('run-label').textContent = compareMode ? 'Compare' : discovery ? 'Refresh' : 'Run request';
    byId('reset').hidden = discovery || compareMode;
    byId('reset').title = configure ? 'Restore default settings' : 'Restore this example';
    byId('key').hidden = byId('edit').hidden = copyInput.hidden = !isRPC();
    form.hidden = !configure;
    docs.hidden = !discovery;
    byId('stats').hidden = !compareMode;
    byId('left-foot').textContent = isRPC() ? 'Edit the JSON to try another request.'
      : configure ? 'Changes last until the page reloads.' : compareMode ? 'MCP result only, excluding the JSON-RPC envelope.'
        : 'Previewed with anonymous access.';
    copyOutput.setAttribute('aria-label', copyOutput.title = configure ? 'Copy TypeScript' : 'Copy response');
    const samples = presets(config)[mode];
    if (configure) fillForm();
    else if (discovery) {
      docs.replaceChildren(...samples.map(([label, route], index) => {
        const button = element('button', label, 'pg-doc');
        button.append(element('code', route));
        button.addEventListener('click', () => pick(index));
        return button;
      }));
    } else {
      picker.replaceChildren(...samples.map(([label], index) => new Option(label, index)));
      picker.selectedIndex = examples[mode];
    }
    pick(examples[mode]);
  }

  function activate(tab) {
    history.replaceState(history.state, '', '#' + tab.id);
    tab.focus({ preventScroll: true });
    switchTo(tab.id);
  }
  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', event => {
      const index = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length,
        Home: 0, End: tabs.length - 1 }[event.key];
      if (typeof index !== 'number') return;
      event.preventDefault();
      activate(tabs[index]);
    });
  }
  byId('run').addEventListener('click', event => run(event.isTrusted));
  byId('reset').addEventListener('click', () => {
    if (mode === 'config') {
      config = defaults;
      examples.discovery = 0;
      drafts.clear();
      switchTo(mode);
    } else {
      drafts.delete(key());
      pick(examples[mode]);
    }
  });
  picker.addEventListener('change', () => pick(picker.selectedIndex));
  toggle.addEventListener('click', () => showHeaders(byId('headers').hidden));
  input.addEventListener('scroll', () => { byId('lines').scrollTop = input.scrollTop; });
  input.addEventListener('input', () => {
    drafts.set(key(), input.value);
    ++sequence;
    byId('run').disabled = false;
    status('Edited · run again');
    lines();
  });
  if (/Mac|iPad|iPhone/.test(navigator.platform)) byId('key').textContent = '⌘ ↵';
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (!event.repeat && !byId('run').disabled) run(event.isTrusted);
    }
  });
  form.addEventListener('input', () => {
    try {
      const next = settings(Object.fromEntries(new FormData(form)));
      if (next.tool !== config.tool) drafts.clear();
      if (next.guides !== config.guides) examples.discovery = 0;
      config = next;
      run();
    } catch (err) {
      status('Invalid settings', 'error');
      output(err.message, 'Other tabs keep the last valid settings.', true);
    }
  });
  form.addEventListener('submit', event => event.preventDefault());
  for (const button of root.querySelectorAll('[data-pg-copy]')) {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.dataset.pgCopy);
      try {
        await navigator.clipboard.writeText(target.value ?? target.textContent);
        button.classList.add('pg-copied');
        byId('copy-note').textContent = 'Copied to clipboard';
        setTimeout(() => { button.classList.remove('pg-copied'); byId('copy-note').textContent = ''; }, 1800);
      } catch {
        if (target === input) input.select();
        else window.getSelection().selectAllChildren(target);
        status('Selected · copy manually');
      }
    });
  }
  window.addEventListener('hashchange', () => switchTo(location.hash.slice(1)));
  switchTo(location.hash.slice(1));
}

if (typeof document !== 'undefined') {
  const root = document.querySelector('[data-pg-root]');
  if (root) import('../demo/sdks/typescript/src/index.js').then(sdk => mount(root, sdk)).catch(error => {
    root.querySelector('#pg-status').textContent = 'Unable to load SDK';
    root.querySelector('#pg-code').textContent = 'Reload this page to retry. ' + error.message;
  });
}
