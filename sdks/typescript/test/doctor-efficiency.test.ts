import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { agentNotice, createAgentGateway, nodeHandler, probeSite, type JsonSchema, type McpTool } from '../src/index.ts';

const mode = { type: 'string', enum: ['full', 'compact'], default: 'full' };
function tool(name: string, description?: string, responseMode: JsonSchema = mode): Omit<McpTool, 'handler'> {
  return { name, description, inputSchema: { type: 'object', properties: { responseMode } }, public: true };
}

// Let the gateway serve its own instructions, tool listing and card in both protocols.
async function probe(tools: Omit<McpTool, 'handler'>[], instructions?: string, variant?: 'legacy' | 'invalid-list') {
  const server = createServer();
  await once(server.listen(0, '127.0.0.1'), 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    let calls = 0;
    const gateway = createAgentGateway({
      site: { name: 'Test shop', url },
      mcp: {
        instructions,
        tools: tools.map(t => ({ ...t, handler() { calls++; return { content: [] }; } })),
      },
    });
    const handle = nodeHandler(gateway);
    server.on('request', (req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        return res.end(agentNotice(gateway) +
          '<a href="/mcp">MCP</a><a href="/.well-known/mcp-server-card.json">Tools</a>');
      }
      const method = req.headers['mcp-method'];
      if (variant === 'legacy' && method === 'server/discover') return res.writeHead(405).end();
      if (variant === 'invalid-list' && method === 'tools/list') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools: null } }));
      }
      void handle(req, res);
    });
    const report = await probeSite(url, { disabledSurfaces: ['guides', 'a2a'] });
    assert.equal(calls, 0);
    assert.equal(report.toolCalls, 0);
    assert.equal(report.incomplete, false);
    assert.equal(report.handshake?.method, variant === 'legacy' ? 'initialize' : 'server/discover');
    const invalid = variant === 'invalid-list';
    assert.equal(report.checks.find(c => c.id === 'mcp.tools-list')?.status, invalid ? 'fail' : 'pass');
    assert.equal(report.ok, !invalid, JSON.stringify(report.checks.filter(c => c.status === 'fail')));
    assert.doesNotMatch(JSON.stringify(report), /fixture-only/);
    return report.checks.filter(c => c.id === 'mcp.compact-guidance');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('Doctor warns once when compact quotes are only discoverable in the input schema', async () => {
  const checks = await probe([
    tool('quote_cart', 'Price the basket.', { ...mode, description: 'Choose compact for totals. fixture-only' }),
    tool('list_orders'),
  ], 'Show all pickup dates. fixture-only');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, 'warn');
  assert.match(checks[0].observed ?? '', /quote_cart/);
  assert.match(checks[0].observed ?? '', /list_orders/);
  assert.match(checks[0].remediation ?? '', /responseMode.*compact/i);
  assert.match(checks[0].remediation ?? '', /description|instructions/i);
});

test('Doctor accepts explicit guidance in tool descriptions, including const alternatives', async () => {
  const modes = [{ const: 'compact' }, { const: 'full' }];
  for (const schema of [{ oneOf: modes }, { anyOf: modes }]) {
    const checks = await probe([tool('quote_cart', 'Use compact mode for totals. fixture-only', schema)]);
    assert.deepEqual(checks.map(c => c.status), ['pass']);
  }
});

test('Doctor accepts server instructions from either handshake for one eligible tool', async () => {
  for (const variant of [undefined, 'legacy'] as const) {
    const checks = await probe([tool('quote_cart')], 'Prefer responseMode: "compact" unless you need images. fixture-only', variant);
    assert.deepEqual(checks.map(c => c.status), ['pass']);
  }
});

test('Doctor associates instructions with the named tool and ignores unrelated mentions of compact', async () => {
  const checks = await probe([
    tool('quote_cart'),
    tool('search_inventory', 'Search compact cars and trucks.'),
    tool('list_orders', 'Choose responseMode: "compact" for a summary.'),
  ], 'For quote_cart prefer responseMode: "compact" to get just the totals.');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, 'warn');
  assert.match(checks[0].observed ?? '', /search_inventory/);
  assert.doesNotMatch(checks[0].observed ?? '', /quote_cart|list_orders/);
});

test('Doctor does not transfer guidance from another named tool to the only eligible tool', async () => {
  const checks = await probe([
    tool('quote_cart'),
    tool('lookup', 'List options.', { enum: ['text', 'json'] }),
  ], 'For lookup use responseMode: "compact" when possible.');
  assert.deepEqual(checks.map(c => c.status), ['warn']);
  assert.match(checks[0].observed ?? '', /quote_cart/);
});

test('Doctor keeps sequential recommendations separate and accepts unambiguous prose', async () => {
  const tools = [tool('get_product'), tool('quote_cart')];
  const [warning] = await probe(tools, 'Call get_product, then use quote_cart with "responseMode": "compact".');
  assert.equal(warning.status, 'warn');
  assert.match(warning.observed ?? '', /get_product/);
  assert.doesNotMatch(warning.observed ?? '', /quote_cart/);
  const nullable = { type: ['string', 'null'], enum: ['compact', 'full', null] };
  const [single] = await probe([tool('quote_cart', undefined, nullable)], 'Choose compact mode for totals.');
  assert.equal(single.status, 'pass');
});

test('Doctor omits compact guidance for unrelated schemas and failed listings', async () => {
  assert.deepEqual(await probe([
    tool('lookup', 'List options.', { enum: ['text', 'json'] }),
    tool('single', 'No format choice.', { enum: ['compact'] }),
    { name: 'search_cars', public: true, inputSchema: { type: 'object', properties: { size: mode } } },
  ]), []);
  assert.deepEqual(await probe([tool('quote_cart')], undefined, 'invalid-list'), []);
});
