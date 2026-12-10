import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const gateway = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example', description: 'Commercial kitchen supplies.' },
  mcp: {
    serverInfo: { name: 'mentor-kitchen', version: '1.0.0' },
    tools: [{
      name: 'lookup_product', description: 'Find a product.', inputSchema: { type: 'object' },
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

test('the catalog lists the MCP server card and the A2A agent card', async () => {
  const catalog = await (await gateway().handle(new Request('http://localhost/.well-known/ai-catalog.json'))).json();
  const byType = new Map(catalog.entries.map((e: any) => [e.type, e]));
  assert.equal((byType.get('application/mcp-server-card+json') as any).url, 'https://kitchen.example/.well-known/mcp-server-card.json');
  assert.equal((byType.get('application/a2a-agent-card+json') as any).url, 'https://kitchen.example/.well-known/agent-card.json');
});

test('GET /.well-known/mcp-server-card.json describes the MCP endpoint', async () => {
  const res = await gateway().handle(new Request('http://localhost/.well-known/mcp-server-card.json'));
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.transport.type, 'streamable-http');
  assert.equal(card.transport.url, 'https://kitchen.example/mcp');
  assert.equal(card.tools[0].name, 'lookup_product');
});

test('every response advertises the catalog with a Link rel=ai-catalog header', async () => {
  const res = await gateway().handle(new Request('http://localhost/health'));
  assert.match(res.headers.get('link') ?? '', /rel="ai-catalog"/);
});
