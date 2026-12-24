// Reference application for the wire contract. Only this service uses Node.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const ref = process.env.AGENTGATE_REFERENCE || 'connect/artifacts/installed/node_modules/@bdbrown4/agentgate/dist/index.js';
const {
  agentDiscoveryHeaders, agentHeadTags, agentNotice, createAgentGateway, markdownHeaders, nodeHandler, prefersMarkdown,
} = await import(pathToFileURL(resolve(ref)));
const key = process.env.AGENTGATE_PREVIEW_TOKEN;
const port = Number(process.env.PORT);
if (!key || !Number.isInteger(port) || port <= 0) throw Error('Missing test credentials or port.');
const url = 'http://127.0.0.1:' + port;
const name = 'Example Bakery';
const description = 'Pickup quotes for a local bakery.';
const instructions = 'Use quote_cart for an estimate. No inventory is held and no payment is taken.';
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tool = {
  name: 'quote_cart', title: 'Quote a basket', description: 'Price a basket of sourdough loaves.', public: true, annotations,
  inputSchema: { type: 'object', additionalProperties: false, required: ['quantity'], properties: {
    quantity: { type: 'integer', minimum: 1, maximum: 12 }, sliced: { type: 'boolean', default: false },
  } },
  outputSchema: { type: 'object', additionalProperties: false, required: ['totalCents', 'currency', 'sliced'],
    properties: { totalCents: { type: 'integer' }, currency: { type: 'string' }, sliced: { type: 'boolean' },
      detail: { type: 'string', 'x-agentgate-compact': 'omit' } } },
  handler: ({ quantity, sliced = false }, ctx) => {
    ctx.progress?.(1, 1, 'Priced');
    return { content: [{ type: 'text', text: 'Estimated total $' + (quantity * 10) + '.00.' }],
      structuredContent: { totalCents: quantity * 1000, currency: 'USD', sliced, detail: 'Pickup only.' } };
  },
};
const policy = {
  name: 'Pickup policy', uri: 'bakery://policy', mimeType: 'text/plain',
  read: () => ({ contents: [{ uri: 'bakery://policy', mimeType: 'text/plain', text: 'Pickup only.' }] }),
};
const prompt = {
  name: 'plan', description: 'Plan pickup.', arguments: [{ name: 'day', required: true }],
  get: ({ day }) => ({ messages: [{ role: 'user', content: { type: 'text', text: 'Pickup on ' + day } }] }),
};
const gateway = createAgentGateway({
  site: { name, url, description },
  auth: { keys: [{ key, name: 'reader', scopes: ['inventory:read'] }] },
  cors: { origins: ['https://reader.example'] },
  rateLimit: false,
  guides: {agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true, facts: [{title: 'Policy', body: 'Pickup only.'}]},
  mcp: {
    serverInfo: { name: 'bakery', version: '1.0.0' }, instructions,
    tools: [tool, {
      name: 'stock', description: 'Read internal stock.', annotations, scopes: ['inventory:read'],
      inputSchema: { type: 'object', additionalProperties: false },
      handler: () => ({ content: [{ type: 'text', text: '8 loaves' }], structuredContent: { remaining: 8 } }),
    }],
    resources: [policy, { ...policy, uri: 'bakery://orders', name: 'Order instructions', scopes: ['inventory:read'],
      read: () => ({ contents: [{ uri: 'bakery://orders', text: 'Staff only.' }] }) }],
    prompts: [prompt, { ...prompt, name: 'staff', scopes: ['inventory:read'] }],
  },
  webMcp: { credentials: 'omit', result: 'structured' },
  a2a: {
    public: true, provider: { organization: name, url }, documentationUrl: url + '/agents',
    skills: [{ id: 'plan', name: 'Plan pickup', description: 'Check pickup details.' }],
    onMessage: (message) => ({ kind: 'message', messageId: crypto.randomUUID(), role: 'agent',
      parts: [{ kind: 'text', text: 'Pickup only.' }, { kind: 'data', data: { pickup: true } }] }),
  },
});
const md = '# Example Bakery\n\nConnect via MCP at ' + url + '/mcp\n\nPickup only.\n';
const links = { absolute: true, page: { markdownUrl: '/index.md' } };
function home(req) {
  const headers = agentDiscoveryHeaders(gateway, links);
  if (new URL(req.url).pathname === '/index.md' || prefersMarkdown(req.headers.get('accept'))) {
    return new Response(md, { headers: markdownHeaders(md, { headers, tokens: true }) });
  }
  const html = '<!doctype html><html><head>' + agentHeadTags(gateway, links) +
    '</head><body><h1>Example Bakery</h1><p>Connect via MCP at <a href="/mcp">' + url + '/mcp</a></p>' +
    agentNotice(gateway, links) +
    '<a href="/.well-known/mcp-server-card.json">MCP tool card</a> <a href="/.well-known/agent-card.json">A2A card</a></body></html>';
  return new Response(html, { headers: { ...headers, vary: 'Accept', 'content-type': 'text/html; charset=utf-8' } });
}
gateway.route('GET', '/', home);
gateway.route('GET', '/index.md', home);
// A bundler can import the same module from @bdbrown4/agentgate/webmcp.
const loader = readFileSync(resolve(dirname(ref), 'webmcp.js'), 'utf8');
gateway.route('GET', '/webmcp.mjs', () => new Response(loader, { headers: { 'Content-Type': 'text/javascript' } }));
gateway.route('HEAD', '/', home);
gateway.route('HEAD', '/index.md', home);
createServer(nodeHandler(gateway)).listen(port, '127.0.0.1');
