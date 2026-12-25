import { createHash } from 'node:crypto';
import {
  agentDiscoveryHeaders, agentHeadTags, escapeHtml, markdownHeaders, markdownPage, type AgentGateway,
} from '../../sdks/typescript/src/index.ts';
import { hostedProducts, money } from '../showcase/catalog.ts';

const shop = 'https://bdbrown4.github.io/agentgate/demo/';
const tools = [
  ['get_product', 'Look up a product by ID for its price, unit and stock.', '{"id":"olive-oil"}'],
  ['search_products', 'Find products by keyword and set an optional price limit.', '{"query":"oil","maxPrice":15}'],
  ['list_categories', 'See each category and its product count.', '{}'],
] as const;
const example = hostedProducts.find(product => product.id === 'olive-oil');
if (!example) throw new Error('Missing hosted catalog example');
const { name, stock, unit } = example;
const price = money(example.price);
const counts = 'We count successful MCP discovery, tool listings and tool calls by UTC day for up to 90 days. ' +
  'Counters contain no identifiers, arguments or results. Send DNT: 1 or Sec-GPC: 1 to opt out. Hosting logs are separate.';

function markdown(gateway: AgentGateway): string {
  return [
    '# Mentor Kitchen Supply',
    'MCP endpoint ' + gateway.absolutePath('/mcp'),
    '',
    'Connect over Streamable HTTP without a key. This read-only demo uses ' + hostedProducts.length
      + ' fictional products and fixed inventory. It cannot create quotes, change stock or place orders.',
    '',
    '## Tools and example inputs',
    '',
    ...tools.map(([tool, summary, args]) => '- `' + tool + '` ' + summary + ' Try `' + args + '`.'),
    '',
    'The olive-oil lookup returns ' + name + ' at ' + price + ' per ' + unit + ' with ' + stock + ' in stock.',
    '',
    counts,
    '',
    '- [Connection card](' + gateway.absolutePath('/mcp/server-card') + ')',
    '- [Tool definitions](' + gateway.absolutePath('/.well-known/mcp-server-card.json') + ')',
    '- [Agent guide](' + gateway.absolutePath('/agents.md') + ')',
    '- [Browser shop](' + shop + ') for simulated orders in a separate sandbox.',
    '',
  ].join('\n');
}

const style = `
:root { --green:#174e3d; --ink:#202a23; --quiet:#505c52; --line:#d7d1bf; --paper:#f6f2e9; --copper:#954526 }
* { box-sizing:border-box }
body { margin:0; background:var(--paper); color:var(--ink); font:16px/1.55 "Avenir Next","Segoe UI",system-ui,sans-serif }
header,main,footer { max-width:1140px; width:90%; margin:auto }
header,footer,.address,.facts { display:flex; align-items:center; justify-content:space-between; gap:16px }
header,footer { padding:22px 0; flex-wrap:wrap; font-size:14px }
header { border-bottom:1px solid var(--line) }
footer { border-top:1px solid var(--line); color:var(--quiet) }
nav { display:flex; gap:10px 22px; flex-wrap:wrap }
a { color:var(--green); text-underline-offset:4px }
a:hover { color:var(--copper) }
:focus-visible { outline:3px solid var(--copper); outline-offset:4px }
h1,h2,h3,.brand { margin:0; font-family:"Iowan Old Style","Palatino Linotype",Georgia,serif; line-height:1.06; letter-spacing:-.025em }
.brand { font-size:22px; font-weight:bold }
h1 { font-size:clamp(42px,5vw,68px); text-wrap:balance; max-width:15ch }
h2 { font-size:clamp(28px,3vw,38px) }
p { margin:12px 0; color:var(--quiet); max-width:59ch }
code,.label { font-family:ui-monospace,Consolas,monospace; font-size:14px; overflow-wrap:anywhere }
.label { display:block; text-transform:uppercase; font-weight:600; letter-spacing:.115em; font-size:12px; color:var(--copper); margin-bottom:14px }
.connect { display:grid; grid-template-columns:minmax(0,1.45fr) minmax(320px,1fr); gap:6%; align-items:center; padding:clamp(36px,6vw,78px) 0 }
.address { padding:8px 8px 8px 16px; background:#fffdf8; border:1px solid #c5bfab; border-radius:10px; margin-top:24px }
#endpoint { user-select:all; font-size:15px }
button { border:0; border-radius:6px; padding:11px 16px; cursor:pointer; font:inherit; font-size:14px; font-weight:600; white-space:nowrap; background:var(--green); color:white }
button:hover { background:#103629 }
#status { display:block; min-height:1.55em; font-size:14px; color:var(--green); margin-top:6px }
figure { border-radius:16px; padding:28px; margin:0; color:var(--paper); background:var(--green) }
figure .label { color:#ebe2bd }
.facts svg { flex:none; width:30%; max-width:100px }
figure h2 { font-size:clamp(26px,3vw,36px); max-width:12ch; font-weight:normal }
figure p { color:#e2ecd9; text-wrap:balance }
figcaption { border-top:1px solid #71917d; padding-top:16px; margin-top:20px; color:#fff6d6 }
figcaption code { display:block; font-size:13px }
.tools { padding-bottom:52px }
dl { margin:24px 0 0 }
dl div { display:grid; grid-template-columns:1fr 1.75fr 1.45fr; align-items:baseline; gap:16px; padding:18px 0; border-top:1px solid var(--line) }
dt code { font-size:16px; font-weight:bold; color:var(--green) }
dd { margin:0; font-size:15px; color:var(--quiet) }
dd code { background:#eae5d9; color:var(--ink); padding:5px 8px; display:inline-block; border-radius:5px; max-width:100% }
@media(max-width:870px) {
  header,main,footer { max-width:630px }
  .connect { grid-template-columns:100%; gap:22px }
  dl div { grid-template-columns:100%; gap:8px }
  figure { padding:22px }
}
@media(max-width:480px) {
  .address { flex-wrap:wrap; padding:12px; gap:12px }
  button { width:100% }
  #endpoint { font-size:14px }
  .label { font-size:11px }
}
`;

const script = `
const copy = document.getElementById('copy');
const endpoint = document.getElementById('endpoint');
const statusText = document.getElementById('status');
copy.hidden = false;
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(endpoint.textContent);
    statusText.textContent = 'MCP URL copied.';
  } catch {
    window.getSelection()?.selectAllChildren(endpoint);
    statusText.textContent = 'Select the URL and copy it manually.';
  }
});
`;

// Only the exact inline assets above and the same-origin WebMCP runtime are needed.
const hash = (source: string) => "'sha256-" + createHash('sha256').update(source).digest('base64') + "'";
const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  "connect-src 'self'", "img-src data:", "style-src " + hash(style), "script-src 'self' " + hash(script),
].join('; ');

const page = { absolute: true, page: { markdownUrl: '/index.md' } };

function html(gateway: AgentGateway): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mentor Kitchen Supply · AgentGate MCP demo</title>
<meta name="description" content="Connect an MCP client to a read-only catalog of kitchen supplies. Try three public tools with sample prices and inventory.">
<link rel="icon" href="data:,">
${agentHeadTags(gateway, page)}
<style>${style}</style>
<script src="/webmcp.js" defer></script>
</head>
<body>
<header>
  <span class="brand">Mentor Kitchen Supply</span>
  <nav aria-label="Demo"><a href="/agents">Agent guide</a><a href="${shop}">Open browser shop ↗</a></nav>
</header>
<main>
  <section class="connect" aria-labelledby="title">
    <div>
      <span class="label">AgentGate demo &nbsp; / &nbsp; Remote MCP</span>
      <h1 id="title">Connect your MCP client</h1>
      <p>Choose <strong>Streamable HTTP</strong> and paste this server URL into your client. Explore ${hostedProducts.length} fictional products with three read-only tools. No sign-in or API key required.</p>
      <div class="address">
        <code id="endpoint">${escapeHtml(gateway.absolutePath('/mcp'))}</code>
        <button hidden type="button" id="copy">Copy URL</button>
      </div>
      <span id="status" role="status"></span>
    </div>
    <figure>
      <span class="label">Sample lookup</span>
      <div class="facts">
        <div>
          <h2>${escapeHtml(name)}</h2>
          <p>${price} per ${escapeHtml(unit)} · ${stock} in stock</p>
        </div>
        <svg viewBox="0 0 100 146" aria-hidden="true" fill="none">
          <ellipse cx="50" cy="137" rx="46" ry="6" fill="#113b2f"/>
          <path d="M44 10h16v38c0 12 14 12 14 26v55q0 7-7 7H37q-7 0-7-7V74c0-14 14-14 14-26Z" fill="#a9ac54" stroke="#f5e8b7" stroke-width="2"/>
          <path d="M39 120V73c0-11 11-12 11-24V10" stroke="#d6dc8d" stroke-width="5"/>
          <rect x="41" y="3" width="22" height="15" rx="3" fill="#dc935e"/>
          <path d="M29 78h46v42H29Z" fill="#f5e8b7"/>
          <path d="M43 111l17-26" stroke="#184d3a" stroke-width="2"/>
          <path d="M49 102Q36 98 43 88Q51 90 49 102M52 98Q62 95 65 87Q56 85 52 98" fill="#30694b"/>
          <ellipse cx="56" cy="105" rx="5" ry="7" fill="#858935" transform="rotate(-28 56 105)"/>
        </svg>
      </div>
      <figcaption><code>get_product &nbsp; ${tools[0][2]}</code></figcaption>
    </figure>
  </section>
  <section class="tools" aria-labelledby="tools">
    <h2 id="tools">Try a catalog lookup</h2>
    <p>Run a tool with the input below. Stock stays fixed here. Use the <a href="${shop}">browser shop</a> to simulate quotes and orders.</p>
    <dl>
      ${tools.map(([tool, summary, args]) => `<div>
        <dt><code>${tool}</code></dt>
        <dd>${summary}</dd>
        <dd><code>${escapeHtml(args)}</code></dd>
      </div>`).join('\n')}
    </dl>
  </section>
</main>
<footer>
  <p>${counts}</p>
  <a href="https://bdbrown4.github.io/agentgate/">AgentGate documentation</a>
  <nav aria-label="Discovery">
    <a href="/mcp">MCP endpoint</a>
    <a href="/mcp/server-card">Connection card</a>
    <a href="/.well-known/mcp-server-card.json">Tool definitions</a>
    <a href="/.well-known/ai-catalog.json">AI catalog</a>
    <a href="/agents.md">agents.md</a>
    <a href="/llms.txt">llms.txt</a>
    <a href="/index.md">Page Markdown</a>
  </nav>
</footer>
<script>${script}</script>
</body>
</html>`;
}

/** Public landing page. The caller routes / and /index.md to the same gateway. */
export async function home(request: Request, gateway: AgentGateway): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const headers = {
    ...agentDiscoveryHeaders(gateway, page),
    'Content-Security-Policy': policy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
  const head = request.method === 'HEAD';
  if (new URL(request.url).pathname === '/index.md') {
    const text = markdown(gateway);
    return new Response(head ? null : text, { headers: markdownHeaders(text, { headers, tokens: true }) });
  }
  const negotiated = await markdownPage(request, { render: () => markdown(gateway), headers, tokens: true });
  return negotiated ?? new Response(head ? null : html(gateway), {
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  });
}
