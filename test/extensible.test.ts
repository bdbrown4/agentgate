import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { importOpenApiTools } from '../src/importers/openapi.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';

const echoTool: McpTool = {
  name: 'echo_tool',
  public: true,
  inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
  handler: (args: { note?: string }) => ({ content: [{ type: 'text', text: `echo: ${args.note}` }] }),
};

const callTool = async (
  gateway: ReturnType<typeof createAgentGateway>,
  name: string,
  args: unknown,
): Promise<{ text: string; isError: boolean }> => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = await res.json();
  return { text: body.result?.content?.[0]?.text ?? body.error?.message, isError: Boolean(body.result?.isError) };
};

// ── A1: a host-supplied validator ────────────────────────────────────

test('a custom validator decides what tool arguments are valid', async () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [echoTool] },
    validator: (_schema, value) =>
      (value as { note?: string }).note === 'bad' ? '$.note: is cursed' : null,
  });

  const rejected = await callTool(gateway, 'echo_tool', { note: 'bad' });
  assert.match(rejected.text, /\$\.note: is cursed/);

  const accepted = await callTool(gateway, 'echo_tool', { note: 'good' });
  assert.equal(accepted.text, 'echo: good');
});

test('without a custom validator the built-in JSON Schema check still runs', async () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: {
      tools: [{
        name: 'needs_amount',
        public: true,
        inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
        handler: () => ({ content: [{ type: 'text', text: 'ran' }] }),
      }],
    },
  });
  const { text } = await callTool(gateway, 'needs_amount', {});
  assert.match(text, /\$\.amount: required/);
});

// ── A2: namespace control at use() time ──────────────────────────────

const forecastPlugin = {
  name: 'weather',
  setup: (api: { tool: (tool: McpTool) => void }) => {
    api.tool({ name: 'forecast', public: true, inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'sunny' }] }) });
  },
};

test('use() can apply a namespace the plugin did not declare', () => {
  const gateway = createAgentGateway({ site: { name: 'X', url: 'https://x.example' } });
  gateway.use(forecastPlugin, { namespace: 'w' });
  assert.ok(gateway.registry.tools.has('w__forecast'));
  assert.equal(gateway.registry.tools.ownerOf('w__forecast'), 'weather');
});

test('use() with namespace false keeps the plain name even if the plugin declared one', () => {
  const gateway = createAgentGateway({ site: { name: 'X', url: 'https://x.example' } });
  gateway.use({ ...forecastPlugin, namespace: 'weather' }, { namespace: false });
  assert.ok(gateway.registry.tools.has('forecast'));
  assert.ok(!gateway.registry.tools.has('weather__forecast'));
});

// ── A3: YAML stays with the host ─────────────────────────────────────

test('a raw document is parsed by the host-supplied parser', () => {
  const raw = 'openapi: 3.1.0\npaths:\n  /ping:\n    get:\n      operationId: ping';
  const tools = importOpenApiTools({
    document: raw,
    parseDocument: (text) => {
      assert.equal(text, raw);
      return { openapi: '3.1.0', paths: { '/ping': { get: { operationId: 'ping' } } } };
    },
    fetch: async () => new Response('pong'),
  });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'ping');
});

test('a raw document without a parser is a clear error', () => {
  assert.throws(
    () => importOpenApiTools({ document: 'openapi: 3.1.0' }),
    /parseDocument/,
  );
});

// ── A4: bring your own authorization server ─────────────────────────

test('an external authorization server is advertised in protected-resource metadata', async () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    auth: { authorizationServer: 'https://login.example.com' },
  });
  const res = await gateway.handle(new Request('https://x.example/.well-known/oauth-protected-resource'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.authorization_servers, ['https://login.example.com']);
  assert.equal(body.resource, 'https://x.example');
  assert.deepEqual(body.bearer_methods_supported, ['header']);
});
