import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { agentDiscoveryHeaders, parseLinkHeader } from '../src/discovery.ts';

const gateway = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example', description: 'Commercial kitchen supplies.' },
  mcp: {
    serverInfo: { name: 'mentor-kitchen', version: '1.0.0' },
    tools: [{
      name: 'lookup_product', description: 'Find a product.', public: true, inputSchema: { type: 'object' },
      handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    }],
  },
  a2a: { skills: [{ id: 's1', name: 'Catalog lookup', description: 'Find products.' }] },
});

test('GET /.well-known/ai-catalog.json is a conformant AI Catalog', async () => {
  const res = await gateway().handle(new Request('http://localhost/.well-known/ai-catalog.json'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/ai-catalog\+json/);
  const catalog = await res.json();
  assert.equal(catalog.specVersion, '0.9');
  assert.equal(catalog.host.displayName, 'Mentor Kitchen Supply');
  assert.ok(Array.isArray(catalog.entries) && catalog.entries.length >= 3);
  for (const entry of catalog.entries) {
    assert.match(entry.identifier, /^urn:air:/);
    assert.equal(typeof entry.type, 'string');
    assert.ok(entry.url || entry.data, 'each entry carries url or data');
  }
});

test('the catalog lists the standard MCP connection card and the A2A agent card', async () => {
  const catalog = await (await gateway().handle(new Request('http://localhost/.well-known/ai-catalog.json'))).json();
  const byType = new Map(catalog.entries.map((e: any) => [e.type, e]));
  assert.equal((byType.get('application/mcp-server-card+json') as any).url, 'https://kitchen.example/mcp/server-card');
  assert.equal((byType.get('application/a2a-agent-card+json') as any).url, 'https://kitchen.example/.well-known/agent-card.json');
  assert.equal((byType.get('text/markdown') as any).url, 'https://kitchen.example/llms.txt', 'llms.txt is listed as the Markdown it actually serves');
});

test('a configured serverCardUrl is the card URL the catalog advertises', async () => {
  const gw = createAgentGateway({ site: { name: 'Kitchen', url: 'https://kitchen.example' }, mcp: { serverCardUrl: 'https://cards.example/kitchen-mcp.json', tools: [] } });
  const catalog = await (await gw.handle(new Request('http://localhost/.well-known/ai-catalog.json'))).json();
  const entry = catalog.entries.find((e: any) => e.type === 'application/mcp-server-card+json');
  assert.equal(entry.url, 'https://cards.example/kitchen-mcp.json');
  const relative = createAgentGateway({ site: { name: 'Kitchen', url: 'https://kitchen.example' }, mcp: { serverCardUrl: 'cards/mcp.json', tools: [] } });
  const relativeCatalog = await (await relative.handle(new Request('http://localhost/.well-known/ai-catalog.json'))).json();
  assert.equal(relativeCatalog.entries.find((e: any) => e.type === 'application/mcp-server-card+json').url, 'https://kitchen.example/cards/mcp.json');
  const site = { name: 'Kitchen', url: 'https://kitchen.example' };
  for (const [serverCardUrl, expected] of [
    ['cards/mcp.json', '/shop/api/cards/mcp.json'], ['/cards/mcp.json', '/cards/mcp.json'],
  ]) {
    const mounted = createAgentGateway({ site, basePath: '/shop/api/', mcp: { serverCardUrl } });
    const response = await mounted.handle(new Request('http://localhost/shop/api/.well-known/ai-catalog.json'));
    const published = (await response.json()).entries.find((e: any) => e.type === 'application/mcp-server-card+json');
    assert.equal(published.url, new URL(expected, site.url).href);
  }
});

test('GET /mcp/server-card is the standard connection card: public facts only', async () => {
  const res = await gateway().handle(new Request('http://localhost/mcp/server-card'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/mcp-server-card\+json/);
  const card = await res.json();
  // The schema wants a namespaced name: the site's reverse-DNS host plus the server.
  assert.equal(card.name, 'example.kitchen/mentor-kitchen');
  assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.equal(card.remotes[0].type, 'streamable-http');
  assert.equal(card.remotes[0].url, 'https://kitchen.example/mcp');
  assert.equal(card.protocolVersion, '2026-07-28', 'protocolVersion comes from the SDK constants');
  assert.ok(card.supportedProtocolVersions.includes('2025-06-18'), 'every supported revision is listed');
  assert.equal(card.transport.type, 'streamable-http');
  assert.equal(card.transport.url, 'https://kitchen.example/mcp');
  assert.ok(card.capabilities.tools, 'the server supports tools');
  assert.equal(card.tools, undefined, 'no tool names in the public card');
});

test('GET /.well-known/mcp-server-card.json describes the MCP endpoint', async () => {
  const res = await gateway().handle(new Request('http://localhost/.well-known/mcp-server-card.json'));
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.transport.type, 'streamable-http');
  assert.equal(card.transport.url, 'https://kitchen.example/mcp');
  assert.equal(card.tools[0].name, 'lookup_product');
  assert.equal(card.protocolVersion, '2026-07-28');
});

test('the slash card aliases the mounted connection card even when the catalog points to a hosted copy', async () => {
  const site = { name: 'Kitchen', url: 'https://kitchen.example' };
  const serverCardUrl = 'https://cards.example/kitchen.json';
  const gw = createAgentGateway({ site, basePath: '/shop/', mcp: { serverCardUrl } });
  const read = (path: string) => gw.handle(new Request(site.url + path));
  const alias = '/.well-known/mcp/server-card.json';
  assert.equal(gw.matchesPath(alias), false);
  assert.equal(gw.matchesPath('/shop' + alias), true);
  const standard = await read('/shop/mcp/server-card');
  const alternate = await read('/shop' + alias);
  assert.equal(alternate.status, 200);
  assert.deepEqual([...alternate.headers], [...standard.headers]);
  const body = await alternate.text();
  assert.equal(body, await standard.text());
  assert.equal(JSON.parse(body).remotes[0].url, site.url + '/shop/mcp');
  const catalog = await (await read('/shop/.well-known/ai-catalog.json')).json();
  assert.deepEqual(catalog.entries.filter((e: any) => e.type === 'application/mcp-server-card+json')
    .map((e: any) => e.url), [serverCardUrl]);
  for (const surfaces of [{ mcp: false }, { aiCatalog: false }]) {
    const off = createAgentGateway({ site, surfaces });
    assert.equal(off.matchesPath(alias), false);
    assert.equal((await off.handle(new Request(site.url + alias))).status, 404);
  }
});

test('every response advertises the catalog with a Link rel=ai-catalog header', async () => {
  const res = await gateway().handle(new Request('http://localhost/health'));
  assert.match(res.headers.get('link') ?? '', /rel="ai-catalog"/);
});

test('merging a gateway advertisement into a host page preserves the typed AI Catalog link', async () => {
  const g = gateway();
  const res = await g.handle(new Request('http://localhost/health'));
  const merged = agentDiscoveryHeaders(g, {
    absolute: true, link: res.headers.get('link'), page: {markdownUrl: '/index.md'},
  });
  const links = parseLinkHeader(merged.link).filter(item => item.rel === 'ai-catalog');
  assert.equal(links.length, 1);
  assert.equal(links[0]?.type, 'application/ai-catalog+json');
});
