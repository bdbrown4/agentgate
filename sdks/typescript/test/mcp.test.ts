import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const gatewayWithTool = (instructions?: string) => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  mcp: {
    serverInfo: { name: 'mentor-kitchen', version: '1.0.0' },
    instructions,
    tools: [{
      name: 'lookup_product',
      description: 'Find a product in the catalog by name.',
      public: true,
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      handler: async (args: { name: string }) => ({ content: [{ type: 'text', text: `found: ${args.name}` }] }),
    }],
  },
});

const rpc = (gateway: ReturnType<typeof gatewayWithTool>, body: unknown) =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  }));

test('initialize negotiates the protocol and describes the server', async () => {
  const res = await rpc(gatewayWithTool(), {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.result.protocolVersion, '2025-03-26');
  assert.equal(body.result.serverInfo.name, 'mentor-kitchen');
  assert.equal(body.result.instructions, 'Agent endpoint for Mentor Kitchen Supply.');
  assert.ok(body.result.capabilities.tools);
});

test('initialize and server/discover share host instructions and the blank-value fallback', async () => {
  for (const instructions of ['  Search first.\nConfirm pickup before ordering.  ', '   ', undefined]) {
    const gateway = gatewayWithTool(instructions);
    const expected = instructions?.trim() || 'Agent endpoint for Mentor Kitchen Supply.';
    const hello = await rpc(gateway, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    assert.equal((await hello.json()).result.instructions, expected);
    const modern = await gateway.handle(new Request('https://kitchen.example/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} },
      } }),
    }));
    const discovery = await modern.json();
    assert.equal(discovery.result.instructions, expected);
    assert.equal(discovery.result._meta['io.modelcontextprotocol/serverInfo'].name, 'mentor-kitchen');
  }
});

test('notifications/initialized is accepted with 202', async () => {
  const res = await rpc(gatewayWithTool(), { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(res.status, 202);
});

test('the 2025-11-25 revision negotiates and refuses JSON-RPC batches', async () => {
  const gateway = gatewayWithTool();
  const init = await rpc(gateway, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  const body = await init.json();
  assert.equal(body.result.protocolVersion, '2025-11-25');
  const batched = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify([{ jsonrpc: '2.0', id: 2, method: 'tools/list' }]),
  }));
  const refused = await batched.json();
  assert.equal(refused.error.code, -32600);
  assert.match(refused.error.message, /2025-11-25/);
});

test('tools/list returns the declared tools', async () => {
  const body = await (await rpc(gatewayWithTool(), { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.equal(body.result.tools.length, 1);
  assert.equal(body.result.tools[0].name, 'lookup_product');
  assert.deepEqual(body.result.tools[0].inputSchema.required, ['name']);
});

test('tools/call invokes the handler with its arguments', async () => {
  const body = await (await rpc(gatewayWithTool(), {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'lookup_product', arguments: { name: 'salt' } },
  })).json();
  assert.deepEqual(body.result, { content: [{ type: 'text', text: 'found: salt' }] });
});

test('tools/call rejects arguments missing a required field', async () => {
  const body = await (await rpc(gatewayWithTool(), {
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lookup_product', arguments: {} },
  })).json();
  assert.equal(body.error.code, -32602);
  assert.match(body.error.message, /name/);
});

test('tools/call rejects arguments of the wrong type', async () => {
  const body = await (await rpc(gatewayWithTool(), {
    jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'lookup_product', arguments: { name: 42 } },
  })).json();
  assert.equal(body.error.code, -32602);
});

test('tools/call on an unknown tool is a JSON-RPC error', async () => {
  const body = await (await rpc(gatewayWithTool(), {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} },
  })).json();
  assert.equal(body.error.code, -32602);
});

test('a GET to /mcp without a session is rejected', async () => {
  const res = await gatewayWithTool().handle(new Request('http://localhost/mcp', { method: 'GET' }));
  assert.equal(res.status, 400);
});
