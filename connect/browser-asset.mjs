// Browser code has one implementation. Each in-process server serializes its
// own endpoint, anonymous tool descriptors and transport into the single slot.
// Run after npm run build. No Node installation in a consuming application.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentGateway, webMcpScript } from '../sdks/typescript/dist/index.js';

const root = fileURLToPath(new URL('../sdks/', import.meta.url));
const gateway = createAgentGateway({
  site: { url: 'https://example.org', name: 'Empty site', description: 'Embed' },
  mcp: { tools: [] },
});
const input = webMcpScript(gateway);
const before = '"/mcp", [], {}, options';
const output = input.replace(before, '...__AGENTGATE_PUBLIC_CONFIG__, options');
if (output === input || output.includes('example.org')) throw Error('Unexpected WebMCP envelope');
const loader = readFileSync(new URL('../sdks/typescript/dist/webmcp.js', import.meta.url), 'utf8');
if (!loader.includes('export function loadWebMcp(') || /^\s*import\s/m.test(loader)) {
  throw Error('The browser loader must be a standalone ES module');
}
for (const path of [
  'python/src/agentgate_connect/webmcp.js', 'go/gateway/webmcp.js',
  'rust/src/gateway/webmcp.js', 'dotnet/AgentGate.Connect/WebMcp.js',
]) {
  keep(path, output);
  keep(path.replace('.js', '.mjs'), loader);
}

function keep(path, output) {
  const file = resolve(root, path);
  if (process.argv.includes('--check')) {
    if (readFileSync(file, 'utf8').replaceAll('\r\n', '\n') !== output.replaceAll('\r\n', '\n')) {
      throw Error('Rebuild ' + path + ' using node connect/browser-asset.mjs');
    }
  } else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, output);
  }
}
