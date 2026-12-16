import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentGateway, ConfigurationError, type GatewayOptions, type McpTool, type StandardSchemaV1,
  validateJsonSchema, type McpToolResult,
} from '../src/index.ts';

const site = { name: 'Store', url: 'https://store.example' };
const input = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } as const;
const output = {
  type: 'object', additionalProperties: false, required: ['price', 'photo'],
  properties: {
    price: { type: 'integer' }, pickup: { type: 'string' },
    photo: { type: 'string', 'x-agentgate-compact': 'omit' },
  },
} as const;
const full = { price: 1000, pickup: 'Friday', photo: 'loaf.jpg' };
const short = { price: 1000, pickup: 'Friday' };
function reply(data: unknown = full): McpToolResult {
  return {
    structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }, { type: 'image', data: 'photo' }],
    _meta: { source: 'store' },
  };
}
const base: McpTool = {
  name: 'product', description: 'Look up a product.', public: true, inputSchema: input, outputSchema: output,
  handler: () => reply(),
};
function fixture(tool: McpTool<any> = base, opts: Partial<GatewayOptions> = {}) {
  const gateway = createAgentGateway({ site, mcp: { tools: [tool], instructions: 'Follow store policy.' }, ...opts });
  async function rpc(method: string, params: object = {}, headers: Record<string, string> = {}) {
    const res = await gateway.handle(new Request(site.url + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method, params }),
    }));
    return await res.json() as any;
  }
  const read = (path: string) => gateway.handle(new Request(site.url + path));
  const call = (args: object, name = tool.name) => rpc('tools/call', { name, arguments: args });
  return { gateway, read, rpc, call };
}

test('generated options and guidance agree on the card, WebMCP, guides, listing and both handshakes', async () => {
  const { rpc, read } = fixture(base, { webMcp: { result: 'structured' }, guides: { llmsTxt: true, agentsMarkdown: true } });
  const [listed] = (await rpc('tools/list')).result.tools;
  const card = await (await read('/.well-known/mcp-server-card.json')).json() as any;
  assert.deepEqual(card.tools, [listed]);
  assert.match(listed.description, /Look up a product\. Use responseMode: "compact"/);
  assert.equal(listed.inputSchema.properties.responseMode.default, 'full');
  assert.deepEqual(listed.inputSchema.required, ['id']);
  assert.equal(listed.outputSchema.anyOf.length, 2);
  assert.doesNotMatch(JSON.stringify(listed), /x-agentgate-compact/);
  for (const data of [full, short]) assert.equal(validateJsonSchema(listed.outputSchema, data), null);
  assert.notEqual(validateJsonSchema(listed.outputSchema.anyOf[0], short), null);
  const script = await (await read('/webmcp.js')).text();
  for (const field of ['description', 'inputSchema', 'outputSchema']) assert.ok(script.includes(JSON.stringify(listed[field])), field);
  for (const path of ['/llms.txt', '/agents.md']) assert.match(await (await read(path)).text(), /responseMode.*compact/, path);
  const version = '2026-07-28';
  const modern = await rpc('server/discover', { _meta: {
    'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
  } }, { 'mcp-protocol-version': version, 'mcp-method': 'server/discover' });
  const legacy = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  for (const welcome of [legacy, modern]) {
    assert.match(welcome.result.instructions, /Follow store policy\./);
    assert.match(welcome.result.instructions, /product.*responseMode.*compact/);
  }
  assert.ok(!('responseMode' in input.properties));
  assert.equal(output.properties.photo['x-agentgate-compact'], 'omit');
});

test('format is isolated from business args and hooks, rejects invalid input and never reruns a handler', async () => {
  const seen: unknown[] = [];
  const { call } = fixture({ ...base, handler(args) { seen.push(args); return reply(); } }, {
    hooks: { beforeToolCall(ctx) { seen.push(ctx.args); }, afterToolCall(ctx, data) { seen.push(ctx.args); assert.deepEqual(data, reply()); } },
  });
  for (const responseMode of [undefined, 'full']) {
    assert.deepEqual((await call({ id: 'a', responseMode })).result, reply());
  }
  assert.deepEqual((await call({ id: 'a', responseMode: 'compact' })).result, {
    structuredContent: short, content: [{ type: 'text', text: JSON.stringify(short) }], _meta: { source: 'store' },
  });
  for (const responseMode of [null, false, 1, '', 'tiny']) {
    assert.equal((await call({ id: 'a', responseMode })).error.code, -32602);
  }
  assert.equal((await call({ responseMode: 'compact' })).error.code, -32602);
  assert.equal((await call({ id: 'a', extra: true, responseMode: 'compact' })).error.code, -32602);
  assert.deepEqual(seen, Array.from({ length: 9 }, () => ({ id: 'a' })));
});

test('cached and post-hook results use the full schema before projection and check the selected shape', async () => {
  const args = { id: 'a', responseMode: 'compact' };
  const cached = fixture({ ...base, handler() { throw Error('must not execute'); } }, { hooks: { beforeToolCall: () => reply() } });
  assert.deepEqual((await cached.call(args)).result.structuredContent, short);
  const invalid = fixture(base, { hooks: { afterToolCall: () => reply({ ...full, photo: 99 }) } });
  const result = (await invalid.call(args)).result;
  assert.ok(result.isError);
  assert.doesNotMatch(JSON.stringify(result), /photo|structuredContent/);
  const errors = fixture({ ...base, handler: () => ({ isError: true, content: [{ type: 'text', text: 'Unavailable' }] }) });
  assert.equal((await errors.call(args)).result.content[0].text, 'Unavailable');
  const checks: unknown[] = [];
  const custom = fixture(base, { validator(schema, data) {
    checks.push(data);
    return checks.length === 3 ? 'Unavailable compact shape' : validateJsonSchema(schema, data);
  } });
  assert.ok((await custom.call(args)).result.isError);
  assert.deepEqual(checks, [{ id: 'a' }, full, short]);
});

test('manual modes pass through unchanged and conflicting automatic modes fail registration', async () => {
  const manual = { ...input, properties: { ...input.properties, responseMode: { type: 'string' } } };
  const { call, gateway, rpc } = fixture({
    ...base, inputSchema: manual, outputSchema: { type: 'object' },
    handler: args => reply({ mode: args.responseMode }),
  });
  assert.deepEqual((await call({ id: 'a', responseMode: 'custom' })).result.structuredContent, { mode: 'custom' });
  assert.deepEqual((await rpc('tools/list')).result.tools[0].description, base.description);
  const conflict = { ...base, name: 'conflict', inputSchema: manual };
  assert.throws(() => gateway.registry.tools.register(conflict), /conflict.*responseMode/);
  assert.equal(gateway.registry.tools.has('conflict'), false);
  assert.throws(() => fixture({ ...base, inputSchema: { ...input, oneOf: [input] } }), ConfigurationError);
  assert.throws(() => fixture({ ...base, inputSchema: { ...input, minProperties: 1 } }), ConfigurationError);
  assert.throws(() => fixture({ ...base, outputSchema: { ...output, $ref: '#/example' } }), ConfigurationError);
});

test('late tools update cached public handshake advice without naming scoped tools', async () => {
  const { gateway, rpc } = fixture({ ...base, name: 'private_info', public: undefined, scopes: ['read'] }, {
    auth: { keys: [{ key: 'test-key', name: 'reader', scopes: ['read'] }] },
  });
  const welcome = async () => (await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} })).result.instructions;
  assert.equal(await welcome(), 'Follow store policy.');
  assert.deepEqual((await rpc('tools/list')).result.tools, []);
  const visible = await rpc('tools/list', {}, { authorization: 'Bearer test-key' });
  assert.match(visible.result.tools[0].description, /compact/);
  gateway.use({ name: 'app', namespace: 'bakery', setup(api) { api.tool(base); } });
  assert.match(await welcome(), /bakery__product/);
  assert.doesNotMatch(await welcome(), /private_info/);
  gateway.registry.tools.unregister('bakery__product');
  assert.equal(await welcome(), 'Follow store policy.');
});

test('Standard Schema receives only business input and still returns transformed arguments', async () => {
  const standard: StandardSchemaV1 = { '~standard': {
    version: 1, vendor: 'example', validate(value) {
      assert.deepEqual(value, { id: 'a' });
      return { value: { id: 'transformed' } };
    },
  } };
  const tool = { ...base, inputSchema: standard, handler(args: any) {
    assert.deepEqual(args, { id: 'transformed' }); return reply();
  } };
  assert.throws(() => fixture(tool), /mcp\.jsonSchema/);
  const { call } = fixture(tool, { mcp: { tools: [tool], jsonSchema: () => input } });
  assert.deepEqual((await call({ id: 'a', responseMode: 'compact' })).result.structuredContent, short);
});
