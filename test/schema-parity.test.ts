import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { importMcp } from '../src/federation/mcp.ts';
import { importOpenApiTools } from '../src/importers/openapi.ts';
import type { StandardSchemaV1 } from '../src/types.ts';
import { validateJsonSchema } from '../src/validate.ts';

const site = { name: 'Schema Lab', url: 'https://schema.example' };
type Gateway = ReturnType<typeof createAgentGateway>;

async function rpc(gateway: Gateway, method: string, params = {}) {
  const res = await gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  assert.equal(res.status, 200);
  return res.json();
}

async function compareBrowserSchemas(gateway: Gateway) {
  const text = await (await gateway.handle(new Request(site.url + '/webmcp.js'))).text();
  const browserTools: Record<string, unknown> = {};
  const modelContext = {
    registerTool: ({ name, inputSchema }: { name: string; inputSchema: unknown }) => {
      browserTools[name] = inputSchema;
    },
  };
  new Function('document', text)({ modelContext });
  const { result } = await rpc(gateway, 'tools/list');
  const card = await gateway.handle(new Request(site.url + '/.well-known/mcp-server-card.json'));
  assert.deepEqual((await card.json()).tools, result.tools);
  assert.deepEqual(browserTools, Object.fromEntries(
    result.tools.map((tool: { name: string; inputSchema: unknown }) => [tool.name, tool.inputSchema]),
  ));
  return browserTools;
}

// The raw library object is deliberately unsuitable for JSON serialization.
const standard: StandardSchemaV1 = {
  '~standard': {
    version: 1, vendor: 'fixture',
    validate: () => ({ issues: [{ message: 'use the original validator' }] }),
  },
};
Object.assign(standard, { instance: standard });
const handler = () => ({ content: [] });
const converted = { type: 'object', properties: { sku: { type: 'string', pattern: '^SKU-' } } };

test('WebMCP and MCP advertise converted Standard Schemas for startup tools and plugins', async () => {
  const gateway = createAgentGateway({
    site,
    auth: { keys: [{ key: 'test-operator', scopes: ['private'] }] },
    mcp: {
      jsonSchema: schema => {
        assert.equal(schema, standard);
        return converted;
      },
      tools: [
        { name: 'plain', public: true, inputSchema: { type: 'object', required: ['value'] }, handler },
        { name: 'lookup', public: true, inputSchema: standard, handler },
        { name: 'private', inputSchema: standard, handler, scopes: ['private'] },
      ],
    },
  });
  gateway.use({ name: 'stock', namespace: 'stock', setup(api) {
    api.tool({ name: 'price', public: true, inputSchema: standard, handler });
  } });
  assert.deepEqual(await compareBrowserSchemas(gateway), {
    plain: { type: 'object', required: ['value'] }, lookup: converted, stock__price: converted,
  });
  const response = await rpc(gateway, 'tools/call', { name: 'lookup', arguments: { sku: 'SKU-123' } });
  assert.match(response.error.message, /use the original validator/);
});

test('WebMCP uses the same object fallback as tools/list when there is no converter', async () => {
  const gateway = createAgentGateway({ site, mcp: { tools: [{ name: 'lookup', public: true, inputSchema: standard, handler }] } });
  assert.deepEqual(await compareBrowserSchemas(gateway), { lookup: { type: 'object' } });
});

test('MCP checks referenced and composed constraints before dispatch', async () => {
  let calls = 0;
  const gateway = createAgentGateway({
    site,
    mcp: { tools: [{
      name: 'lookup',
      public: true,
      inputSchema: {
        type: 'object',
        $defs: { sku: { type: 'string', pattern: '^SKU-[0-9]+$' } },
        properties: { sku: { $ref: '#/$defs/sku' }, source: { const: 'retail' } },
        allOf: [{ required: ['sku'] }, { required: ['source'] }],
      },
      handler: () => { calls++; return { content: [] }; },
    }] },
  });
  for (const args of [{ sku: 'bad', source: 'retail' }, { sku: 'SKU-1' }, { sku: 'SKU-1', source: 'other' }]) {
    const response = await rpc(gateway, 'tools/call', { name: 'lookup', arguments: args });
    assert.equal(response.error.code, -32602);
  }
  assert.equal(calls, 0);
  const response = await rpc(gateway, 'tools/call', { name: 'lookup', arguments: { sku: 'SKU-1', source: 'retail' } });
  assert.deepEqual(response.result.content, []);
  assert.equal(calls, 1);
});

test('imported and federated patterns are checked locally before contacting any remote handler', async () => {
  let requests = 0;
  const version = { type: 'string', pattern: '^v\\d+\\.?\\d*\\.?\\d*$' };
  const peer = createAgentGateway({
    site: { name: 'Peer', url: 'https://peer.example' },
    mcp: { tools: [{ name: 'lookup', public: true, inputSchema: { type: 'object', properties: { version } }, handler }] },
  });
  const remote = await importMcp({
    namespace: 'peer', url: 'https://peer.example/mcp', tools: { lookup: { public: true } },
    fetch: async (url, init) => {
      const request = new Request(String(url), init);
      if (request.method === 'POST' && (await request.clone().json()).method === 'tools/call') requests++;
      return peer.handle(request);
    },
  });
  const api = importOpenApiTools({
    document: { openapi: '3.0.3', servers: [{ url: 'https://api.example' }], paths: {
      '/v': { get: { operationId: 'lookup', parameters: [{ name: 'version', in: 'query', schema: version }] } },
    } },
    public: () => true, fetch: async () => { requests++; return new Response('ok'); },
  });
  const gateway = createAgentGateway({ site, mcp: { tools: [...remote, ...api] } });
  for (const name of ['peer__lookup', 'lookup']) {
    const invalid = await rpc(gateway, 'tools/call', { name, arguments: { version: 'v3.3.alpha' } });
    assert.match(invalid.error.message, /does not match pattern/);
  }
  assert.equal(requests, 0);
  for (const name of ['peer__lookup', 'lookup']) {
    const valid = await rpc(gateway, 'tools/call', { name, arguments: { version: 'v3.3.0' } });
    assert.ok(valid.result);
  }
  assert.equal(requests, 2);
});

test('MCP defaults omitted or null arguments to an empty object and preserves nested nulls', async () => {
  const calls: unknown[] = [];
  const gateway = createAgentGateway({
    site,
    mcp: { tools: [{
      name: 'lookup',
      public: true,
      inputSchema: { type: 'object', properties: { cursor: { type: ['string', 'null'] } } },
      handler: args => { calls.push(args); return { content: [] }; },
    }] },
  });
  for (const params of [{}, { arguments: null }, { arguments: { cursor: null } }]) {
    await rpc(gateway, 'tools/call', { name: 'lookup', ...params });
  }
  assert.deepEqual(calls, [{}, {}, { cursor: null }]);
});

test('imported OpenAPI tools retain format annotations and allow an opt-in strict validator', async () => {
  const calls: string[] = [];
  const store = { type: 'string', format: 'store-id', minLength: 3 };
  const date = { type: 'string', format: 'date' };
  const tools = importOpenApiTools({
    document: {
      openapi: '3.0.3',
      paths: { '/menu': { get: {
        operationId: 'menu',
        parameters: [
          { name: 'store', in: 'query', required: true, schema: store },
          { name: 'date', in: 'query', schema: date },
        ],
      } } },
    },
    baseUrl: 'https://api.example.invalid',
    public: () => true,
    fetch: async url => { calls.push(String(url)); return new Response('bread'); },
  });
  const gateway = createAgentGateway({ site, mcp: { tools } });
  assert.deepEqual(await compareBrowserSchemas(gateway), {
    menu: { type: 'object', required: ['store'], properties: { store, date } },
  });
  const params = { name: 'menu', arguments: { store: 'west', date: '2028-02-29' } };
  const allowed = await rpc(gateway, 'tools/call', params);
  assert.equal(allowed.result.content[0].text, 'bread');
  for (const args of [{ store: 'a' }, { store: 'west', date: '2027-02-29' }]) {
    const invalid = await rpc(gateway, 'tools/call', { name: 'menu', arguments: args });
    assert.equal(invalid.error.code, -32602);
  }
  const strict = createAgentGateway({
    site, mcp: { tools },
    validator: (schema, value) => validateJsonSchema(schema, value, '$', { strictFormats: true }),
  });
  const rejected = await rpc(strict, 'tools/call', params);
  assert.equal(rejected.error.code, -32602);
  assert.match(rejected.error.message, /unsupported string format "store-id"/);
  assert.deepEqual(calls, ['https://api.example.invalid/menu?store=west&date=2028-02-29']);
});

test('host validators retain control of custom keywords and formats', async () => {
  const inputSchema = { type: 'object', properties: { store: { type: 'string', format: 'store-id' } } };
  const gateway = createAgentGateway({
    site,
    validator: (schema, value) => schema === inputSchema && (value as { store: string }).store === 'kitchen' ? null : 'unknown store',
    mcp: { tools: [{ name: 'lookup', public: true, inputSchema, handler }] },
  });
  const response = await rpc(gateway, 'tools/call', { name: 'lookup', arguments: { store: 'kitchen' } });
  assert.deepEqual(response.result.content, []);
  const bad = await rpc(gateway, 'tools/call', { name: 'lookup', arguments: { store: 'unknown' } });
  assert.match(bad.error.message, /unknown store/);
});
