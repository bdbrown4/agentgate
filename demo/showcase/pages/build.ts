// Builds the static GitHub Pages version of the showcase: the storefront
// and console running the real gateway in the browser.
//   node --experimental-strip-types demo/showcase/pages/build.ts
// Output: demo/showcase/pages/out (copied to /demo/ by the docs build).

import { execSync } from 'node:child_process';
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { products } from '../gateway.ts';
import { catalogMarkdown, renderShop } from '../shop-page.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const out = join(here, 'out');
const publicDir = join(repo, 'demo/showcase/public');

console.log('1/5 compiling for the browser');
rmSync(out, { recursive: true, force: true });
execSync('npx tsc -p demo/showcase/pages/tsconfig.json', { cwd: repo, stdio: 'inherit' });

console.log('2/5 copying the storefront');
cpSync(publicDir, out, { recursive: true });

console.log('3/5 writing static discovery documents');
// Advertise the static documents only. A downloadable example card is
// deliberately outside discovery so clients won't try to connect to it.
const { homepage } = JSON.parse(readFileSync(join(repo, 'sdks/typescript/package.json'), 'utf8'));
const demoUrl = new URL('demo/', homepage).href;
const remote = readFileSync(join(repo, 'demo/hosted/origin.txt'), 'utf8').trim();
if (!/^https:\/\/[a-z0-9.-]+$/.test(remote) || /\.(?:invalid|tmp\.now)$/.test(remote)) {
  throw new Error('Expected the verified production HTTPS catalog origin.');
}
const staticLinks = [
  '<link rel="ai-catalog" type="application/json" href="./ai-catalog.json">',
  '<link rel="alternate" type="text/markdown" href="./catalog.md">',
  '<link rel="llms-txt" type="text/plain" href="./llms.txt">',
].join('\n  ');
writeFileSync(join(out, 'catalog.md'), catalogMarkdown(products, { remoteCatalog: remote }));
writeFileSync(join(out, 'llms.txt'), `# Mentor Kitchen Supply

Connect to the [read-only MCP catalog](${remote}/mcp) over Streamable HTTP. Its 12 sample products have fixed stock.

The [browser shop](./) runs its own gateway in the tab for simulated quotes and orders. GitHub Pages serves static files only.

- [Catalog and checkout requirements](./catalog.md)
- [AgentGate documentation](${new URL('agents.md', homepage).href})
`);
writeFileSync(join(out, 'ai-catalog.json'), JSON.stringify({
  specVersion: '0.9',
  host: { displayName: 'Mentor Kitchen Supply demo', identifier: demoUrl, documentationUrl: homepage },
  entries: [
    { identifier: 'urn:air:bdbrown4.github.io:agentgate:demo:catalog', type: 'text/markdown', url: './catalog.md', description: 'Sample products, prices and checkout requirements.' },
    { identifier: 'urn:air:bdbrown4.github.io:agentgate:demo:guide', type: 'text/plain', url: './llms.txt', description: 'Guide to the in-browser demo.' },
  ],
}, null, 2) + '\n');

console.log('4/5 preparing browser modules');
// This optional OAuth transport depends on Node DNS and sockets. The static
// demo never retrieves remote client metadata. Keep that operation disabled.
writeFileSync(join(out, 'sdks/typescript/src/public-https.js'),
  "export async function getPublicHttps() { throw new Error('Remote client metadata is unavailable in the static showcase.'); }\n");
const shim = join(out, 'demo/showcase/browser/crypto-shim.js');
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : entry.name.endsWith('.js') ? [join(dir, entry.name)] : []);
let rewritten = 0;
for (const file of walk(out)) {
  const source = readFileSync(file, 'utf8');
  if (!source.includes('node:crypto')) continue;
  const specifier = relative(dirname(file), shim).split('\\').join('/');
  const rel = specifier.startsWith('.') ? specifier : './' + specifier;
  writeFileSync(file, source.replace(/(['"])node:crypto\1/g, `'${rel}'`));
  rewritten++;
}
console.log(`    rewrote ${rewritten} files`);

// Check the actual emitted imports. Compiling the TypeScript alone cannot
// detect a missing export after the Node-to-browser substitutions above.
const compiled = await import(pathToFileURL(join(out, 'demo/showcase/gateway.js')).href);
const browserGateway = compiled.createShopGateway(compiled.browserOrigin);
const listing = await browserGateway.handle(new Request(new URL('/mcp', compiled.browserOrigin), {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
}));
const tools = (await listing.json()).result?.tools;
if (!listing.ok || !tools?.length) {
  throw new Error('The compiled showcase could not list public MCP tools.');
}
const response = await browserGateway.handle(new Request(new URL('/.well-known/mcp-server-card.json', compiled.browserOrigin)));
const sample = await response.json();
if (!response.ok || sample.transport?.url !== compiled.browserOrigin + '/mcp' ||
    sample.tools?.length !== tools.length || !tools.every(({ name }: { name: string }) => sample.tools.some((t: { name: string }) => t.name === name))) {
  throw new Error('The example card must match the browser gateway and its public tools.');
}
writeFileSync(join(out, 'example-mcp-server-card.json'), JSON.stringify(sample, null, 2) + '\n');

console.log('5/5 adjusting the pages');
const sampleLink = '<a href="./example-mcp-server-card.json" type="application/json">Sample MCP card (JSON)</a>';
const external = `<div class="catalog-connection">
      <a href="${remote}/">Connect an external client ↗</a>
      <span>Read-only catalog · Streamable HTTP · No key</span>
      <div><code id="catalog-endpoint">${remote}/mcp</code>
        <button type="button" id="copy-catalog" class="btn green small" hidden>Copy URL</button></div>
      <span role="status" id="catalog-copy-status"></span>
    </div>`;
const shopLinks = `${external}<div class="demo-files">
      <strong>Static files</strong>
      <a href="./catalog.md">Markdown catalog</a>
      <a href="./ai-catalog.json">AI catalog</a>
      <a href="./llms.txt">llms.txt</a>
      ${sampleLink}
    </div>
    <div class="demo-files">
      <strong>Console previews</strong>
      <a href="console.html?document=.well-known/agent-card.json#discovery">A2A card</a>
      <a href="console.html?document=.well-known/ai-catalog.json#discovery">AI catalog</a>
      <a href="console.html?document=webmcp.js#discovery">WebMCP script</a>
    </div>`;
const shopContext = `<div class="demo-label">Browser demo <a href="${remote}/">Connect an external client ↗</a></div>`;
const consoleContext = `<aside class="demo-context" id="connect">
    <strong>Browser demo</strong>
    <p>Simulate quotes and orders in this tab. To look up products from your own MCP client, use the separate catalog below. It has three read-only tools and fixed inventory.</p>
    ${external}
    <details><summary>Run the full shop locally</summary>
    <p>Clone <a href="https://github.com/bdbrown4/agentgate/tree/main/demo/showcase">the AgentGate repo</a>.
    From the repo root, run <code>npm ci</code> and <code>npm run showcase</code> with Node 22.6+.
    Then use Streamable HTTP at <code>http://localhost:8789/mcp</code> on the same machine.</p></details>
  </aside>`;
const discoveryContext = `<p class="sample-note">These previews use <code>${compiled.browserOrigin}</code> inside this tab only.
    ${sampleLink} · <a href="#connect">Connection options</a> · <a href="${remote}/mcp/server-card">Remote connection card</a></p>`;
for (const page of ['index.html', 'console.html', 'checkout.html']) {
  const file = join(out, page);
  let html = readFileSync(file, 'utf8');
  html = html.replace('<script src="/webmcp.js"></script>', '');
  html = html.replace('<script src="/app.js"></script>', '<script type="module" src="browser.js"></script>\n  <script type="module" src="app.js"></script>');
  html = html.replace('<script src="/console.js"></script>', '<script type="module" src="browser.js"></script>\n  <script type="module" src="console.js"></script>');
  html = html.replace('<script src="/checkout.js"></script>', '<script data-local-checkout src="checkout.js"></script>');
  html = html.replace(/href="\/([^"]*)"/g, (_, path: string) => `href="${path === '' ? './' : path.startsWith('#') ? './' + path : path}"`);
  // Static hosting has no /console or /checkout route; point at the files.
  html = html.replace(/href="console"/g, 'href="console.html"');
  html = html.replace(/href="checkout"/g, 'href="checkout.html"');
  html = html.replace('<link rel="ai-catalog" href=".well-known/ai-catalog.json">', '')
    .replace(/href="(\.well-known\/[\w.-]+)"/g, 'href="console.html?document=$1#discovery"')
    .replace('<body>', '<body data-browser-demo>')
    .replace('<!-- browser-context -->', page === 'index.html' ? shopContext : consoleContext)
    .replace('<!-- browser-discovery -->', discoveryContext)
    .replace(/<!-- shop-documents -->[\s\S]*?<!-- \/shop-documents -->/, shopLinks);
  if (page === 'index.html') html = renderShop(html, products, demoUrl, staticLinks);
  writeFileSync(file, html);
}
writeFileSync(join(out, 'browser.js'), "import './demo/showcase/browser/main.js';\n");

console.log(`done: ${relative(repo, out)}`);
