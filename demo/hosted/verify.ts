// Run from the repo root with the development dependencies installed.
// node --experimental-strip-types demo/hosted/verify.ts <origin>
import assert from 'node:assert/strict';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { probeSite } from '../../sdks/typescript/src/doctor.ts';
import { isRecord } from '../../sdks/typescript/src/doctor-tools.ts';
import { MCP_SERVER_CARD_TYPE, A2A_AGENT_CARD_TYPE } from '../../sdks/typescript/src/surfaces/media-types.ts';

const target = new URL(process.argv[2] ?? '');
const local = ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname);
assert.ok(target.protocol === 'https:' || (local && target.protocol === 'http:'), 'Use HTTPS or local HTTP');
assert.equal(target.href, target.origin + '/', 'Supply only the origin, without credentials, path, query or fragment');
const endpoint = new URL('/mcp', target);
const expected = ['get_product', 'list_categories', 'search_products'];
const info = { name: 'agentgate-demo-verifier', version: '1.0.0' };
const checkHeaders = { 'x-agentgate-check': '1' };

type Tool = { name: string; annotations?: { readOnlyHint?: boolean } };
function checkTools(source: string, tools: Tool[]) {
  assert.deepEqual(tools.map(tool => tool.name).sort(), expected, source);
  for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, true, source + ' ' + tool.name);
}

async function checkDoctor() {
  const report = await probeSite(target.href, {
    frontDoor: true, domainRoot: true, disabledSurfaces: ['a2a'], expectedTools: expected,
    headers: checkHeaders,
  });
  for (const check of report.checks) {
    if (check.status === 'fail' || check.status === 'warn') console.error(check.id, check.observed, check.remediation);
  }
  assert.ok(report.ok && report.summary.warn === 0, 'Doctor must complete without warnings or failures');
  assert.equal(report.toolCalls, 0);
  assert.deepEqual(report.tools.listed.sort(), expected);
  for (const key of ['machineReadable', 'textOnly', 'connection'] as const) {
    assert.equal(report.assessments[key].status, 'pass', report.assessments[key].summary);
  }
  assert.equal(report.assessments.textOnly.html, 'url');
  assert.equal(report.assessments.textOnly.markdown, 'url');
  console.log('PASS Doctor', report.summary, '3 assessments passed, 0 tool calls');
}

async function get(path: string) {
  const response = await fetch(new URL(path, target), { headers: checkHeaders, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200, path);
  return response;
}

async function checkDiscovery() {
  const catalog: { entries: { type: string; url: string }[] } = await (await get('/.well-known/ai-catalog.json')).json();
  const cards = catalog.entries.filter(entry => entry.type === MCP_SERVER_CARD_TYPE);
  assert.deepEqual(cards.map(entry => entry.url), [target.origin + '/mcp/server-card']);
  assert.ok(!catalog.entries.some(entry => entry.type === A2A_AGENT_CARD_TYPE));
  for (const path of [cards[0].url, '/.well-known/mcp/server-card.json']) {
    const card = await (await get(path)).json();
    assert.deepEqual(card.remotes.map(({ type, url }: { type: string; url: string }) => [type, url]),
      [['streamable-http', endpoint.href]], path);
  }
  const inventory = await (await get('/.well-known/mcp-server-card.json')).json();
  assert.equal(inventory.transport.url, endpoint.href);
  checkTools('tool card', inventory.tools);
  // Read the JSON arguments emitted by webMcpScript without evaluating downloaded JavaScript.
  const script = await (await get('/webmcp.js')).text();
  const embedded = script.match(/"\/mcp", (\[.*\]), \{.*\}, options\);/);
  assert.ok(embedded, 'Expected AgentGate WebMCP definitions for /mcp');
  checkTools('WebMCP', JSON.parse(embedded[1]));
  console.log('PASS AI catalog, connection card, alias, tool card and WebMCP');
}

async function checkCatalog(client: LegacyClient | Client) {
  const list = await client.listTools();
  assert.equal(list.nextCursor, undefined);
  checkTools('tools/list', list.tools);

  const lookup = async (name: string, args: Record<string, string> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, name);
    assert.ok(isRecord(result.structuredContent), name);
    return result.structuredContent;
  };
  const product = await lookup('get_product', { id: 'olive-oil' });
  assert.equal(product.id, 'olive-oil');
  assert.equal(product.price, 12.99);
  assert.equal(product.stock, 8);
  const search = await lookup('search_products', { query: 'olive oil' });
  assert.deepEqual(search.products, [product]);
  const { categories } = await lookup('list_categories');
  assert.ok(Array.isArray(categories));
  assert.equal(categories.reduce((sum, category) => sum + category.count, 0), 12);
  const missing = await client.callTool({ name: 'get_product', arguments: { id: 'missing-item' } });
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.content), /no product|not found|unknown product/i);
}

console.log('Verifying', target.origin);
await checkDoctor();
await checkDiscovery();

const legacy = new LegacyClient(info);
const transport = new LegacyTransport(endpoint, { requestInit: { headers: checkHeaders } });
try {
  await legacy.connect(transport);
  assert.equal(transport.sessionId, undefined, 'The legacy connection must be stateless');
  await checkCatalog(legacy);
  console.log('PASS official MCP v1 client', transport.protocolVersion, 'all lookups and unknown item');
} finally {
  await legacy.close();
}

const modern = new Client(info, { versionNegotiation: { mode: 'auto' } });
try {
  await modern.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: checkHeaders } }));
  assert.equal(modern.getProtocolEra(), 'modern');
  assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
  const discovery = await modern.discover();
  assert.ok(discovery.supportedVersions.includes('2025-11-25'));
  await checkCatalog(modern);
  console.log('PASS official MCP v2 client', modern.getNegotiatedProtocolVersion(), 'all lookups and unknown item');
} finally {
  await modern.close();
}
