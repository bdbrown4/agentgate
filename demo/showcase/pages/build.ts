// Builds the static GitHub Pages version of the showcase: the storefront
// and console running the real gateway in the browser.
//   node --experimental-strip-types demo/showcase/pages/build.ts
// Output: demo/showcase/pages/out (deployed as the Pages artifact root).

import { execSync } from 'node:child_process';
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateway } from '../gateway.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '../../..');
const out = join(here, 'out');
const publicDir = join(repo, 'demo/showcase/public');

console.log('1/5 compiling for the browser');
rmSync(out, { recursive: true, force: true });
execSync('npx tsc -p tsconfig.browser.json', { cwd: repo, stdio: 'inherit' });

console.log('2/5 copying the storefront');
cpSync(publicDir, out, { recursive: true });

console.log('3/5 snapshotting the discovery documents');
const docs = ['/llms.txt', '/webmcp.js', '/robots.txt', '/.well-known/ai-catalog.json', '/.well-known/agent-card.json', '/.well-known/mcp-server-card.json', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource'];
for (const path of docs) {
  const res = await gateway.handle(new Request(`http://demo.local${path}`));
  if (!res.ok) {
    console.log(`    skipped ${path} (${res.status})`);
    continue;
  }
  const file = join(out, path.slice(1));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await res.text());
}

console.log('4/5 preparing browser modules');
// This optional OAuth transport depends on Node DNS and sockets. The static
// demo never retrieves remote client metadata. Keep that operation disabled.
writeFileSync(join(out, 'src/public-https.js'),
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
const listing = await compiled.gateway.handle(new Request('http://localhost:8789/mcp', {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
}));
if (!listing.ok || !(await listing.json()).result?.tools?.length) {
  throw new Error('The compiled showcase could not list public MCP tools.');
}

console.log('5/5 adjusting the pages');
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
  writeFileSync(file, html);
}
writeFileSync(join(out, 'browser.js'), "import './demo/showcase/browser/main.js';\n");

console.log(`done: ${relative(repo, out)}`);
