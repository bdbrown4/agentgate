// Exercise the deployment artifact with its own installed SDK, not the checkout.
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = realpathSync(fileURLToPath(new URL('out/catalog/', import.meta.url)));
assert.ok(!existsSync(join(project, 'vercel.js')), 'vercel.js conflicts with the deployment config in vercel.json');
const sdk = join(project, 'node_modules', '@bdbrown4', 'agentgate');
assert.equal(realpathSync(sdk), sdk, 'Use npm ci in the output project to install the published SDK');
process.env.CATALOG_HOST = 'catalog.example';
const { default: app } = await import('./out/catalog/api/index.js');
const origin = 'https://' + process.env.CATALOG_HOST;
const get = path => app.fetch(new Request(origin + path));
assert.equal((await get('/health')).status, 200);
const html = await (await get('/')).text();
assert.ok(html.includes(origin + '/mcp'));
const tools = await (await get('/.well-known/mcp-server-card.json')).json();
assert.equal(tools.transport.url, origin + '/mcp');
assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['get_product', 'list_categories', 'search_products']);
const response = await app.fetch(new Request(origin + '/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'get_product', arguments: { id: 'olive-oil' },
  } }),
}));
const { result } = await response.json();
assert.equal(result.structuredContent.price, 12.99);
assert.equal(result.structuredContent.stock, 8);
console.log('PASS published SDK, catalog HTML, tool card and MCP product lookup');
