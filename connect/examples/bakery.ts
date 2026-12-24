// TypeScript reference service. In a TypeScript app you can also embed AgentGate directly.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createAgentGateway, nodeHandler } from '@bdbrown4/agentgate';

const source = JSON.parse(readFileSync(new URL('./bakery.json', import.meta.url), 'utf8'));
const port = Number(process.argv[process.argv[2] === '--source' ? 3 : 2] ?? 8001);
if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Expected a port');
source.url = 'http://127.0.0.1:' + port + '/mcp';
if (process.argv[2] === '--source') {
  console.log(JSON.stringify(source, null, 2));
} else {
  const key = process.env.AGENTGATE_BAKERY_TOKEN;
  if (!key || !/^[A-Za-z0-9._~+/-]{32,2048}={0,2}$/.test(key)) throw new Error('Missing or invalid service credential');
  const reply = (data: object) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
  const gateway = createAgentGateway({
    site: { name: 'Bakery', url: new URL(source.url).origin },
    auth: { required: true, keys: [{ name: 'gateway', key, scopes: ['connect'] }] },
    surfaces: { a2a: false, aiCatalog: false, llmsTxt: false },
    mcp: { tools: [
      {
        name: 'quote_cart', description: 'Quote sourdough loaves without reserving stock or taking payment.',
        scopes: ['connect'], inputSchema: {
          type: 'object', required: ['quantity', 'sliced'], additionalProperties: false,
          properties: { quantity: { type: 'integer', minimum: 1, maximum: 12 }, sliced: { type: 'boolean' } },
        },
        handler: ({ quantity, sliced }) => reply({ totalCents: Number(quantity) * 1000, currency: 'USD', sliced }),
      },
      {
        name: 'check_inventory', description: "Report the bakery's sample stock.",
        scopes: ['connect'], inputSchema: { type: 'object', properties: {} },
        handler: () => reply({ available: 12 }),
      },
    ] },
  });
  const handle = nodeHandler(gateway);
  createServer((req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.headers.origin !== undefined) { res.writeHead(403).end(); return; }
    if (req.headersDistinct.authorization?.length !== 1) { res.writeHead(401).end(); return; }
    void handle(req, res);
  }).listen(port, '127.0.0.1');
}
