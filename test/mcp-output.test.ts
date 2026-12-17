import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createAgentGateway, type GatewayOptions, type McpTool, type McpToolResult } from '../src/index.ts';

const site = { name: 'Bakery', url: 'https://bakery.example' };
const outputSchema = {
  type: 'object',
  properties: { total: { type: 'integer' }, date: { type: 'string', format: 'date-time' } },
  required: ['total'],
  additionalProperties: false,
} as const;
const quote = (total: unknown) => ({ content: [{ type: 'text', text: String(total) }], structuredContent: { total } });
const tool: McpTool = {
  name: 'quote', public: true, inputSchema: { type: 'object' }, outputSchema,
  handler: () => quote(2000),
};
function fixture(result?: McpToolResult, options: Partial<GatewayOptions> = {}) {
  const calls: (boolean | undefined)[] = [];
  const gateway = createAgentGateway({
    site, mcp: { tools: [{ ...tool, handler: () => result ?? quote(2000) }] },
    onEvent(event) { if (event.type === 'tool_call') calls.push(event.ok); },
    ...options,
  });
  async function rpc(method = 'tools/call') {
    const res = await gateway.handle(new Request(site.url + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: method === 'tools/call' ? { name: 'quote', arguments: {} } : {} }),
    }));
    return await res.json() as any;
  }
  return { calls, gateway, rpc };
}

test('output schemas match on the tool card and tools/list and validate the JSON data the client receives', async () => {
  const { gateway, rpc, calls } = fixture({
    content: [], structuredContent: { total: 2000, date: new Date(0), omitted: undefined },
  });
  const card = await gateway.handle(new Request(site.url + '/.well-known/mcp-server-card.json'));
  assert.deepEqual((await card.json() as any).tools[0].outputSchema, outputSchema);
  assert.deepEqual((await rpc('tools/list')).result.tools[0].outputSchema, outputSchema);
  assert.deepEqual((await rpc()).result.structuredContent, { total: 2000, date: new Date(0).toISOString() });
  assert.deepEqual(calls, [true]);
});

test('registration rejects non-object output schemas even for dynamically registered JS tools', () => {
  const { gateway } = fixture();
  assert.throws(() => gateway.registry.tools.register({
    ...tool, name: 'bad', outputSchema: { type: 'string' } as any,
  }), /outputSchema/);
});

test('missing and invalid output becomes one failed call without echoing either representation', async () => {
  for (const result of [{ content: [] }, { content: [], structuredContent: [] }, quote('incorrect'), quote(NaN)]) {
    const { rpc, calls } = fixture(result);
    const reply = await rpc();
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /output schema/);
    assert.doesNotMatch(JSON.stringify(reply), /incorrect|structuredContent/);
    assert.deepEqual(calls, [false]);
  }
});

test('validation follows both hooks, including cache hits and repaired values', async () => {
  for (const hook of ['beforeToolCall', 'afterToolCall']) {
    const { rpc } = fixture(undefined, { hooks: { [hook]: () => quote('invalid') } });
    assert.equal((await rpc()).result.isError, true);
  }
  const { rpc } = fixture(quote('invalid'), { hooks: { afterToolCall: () => quote(2000) } });
  assert.deepEqual((await rpc()).result, quote(2000));
});

test('the configured JSON validator can check the declared output', async () => {
  const checked: unknown[] = [];
  const { rpc } = fixture(undefined, { validator(schema, value) {
    checked.push(value);
    return schema === outputSchema ? 'private diagnostic' : null;
  } });
  const reply = await rpc();
  assert.deepEqual(checked, [{}, { total: 2000 }]);
  assert.equal(reply.result.isError, true);
  assert.doesNotMatch(JSON.stringify(reply), /private diagnostic/);
});

test('large result sets get a separate bounded validation budget with a private diagnostic', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {});
  const columns = { id: 1, quantity: 2, price: 3, width: 4, depth: 5 };
  const entry = { type: 'object', properties: Object.fromEntries(Object.keys(columns).map(key => [key, { type: 'integer' }])) };
  const rowsSchema = { type: 'object', properties: { rows: { type: 'array', items: entry } } } as const;
  const run = (count: number, invalid = false) => {
    const rows = Array(count).fill(columns);
    if (invalid) rows[count - 1] = { id: 'private-row' };
    return fixture(undefined, {
      mcp: { tools: [{ ...tool, outputSchema: rowsSchema, handler: () => ({
        content: [{ type: 'text', text: 'private-copy' }], structuredContent: { rows },
      }) }] },
    });
  };
  const large = run(8400);
  assert.equal((await large.rpc()).result.structuredContent.rows.length, 8400);
  assert.deepEqual(large.calls, [true]);
  const bad = await run(8400, true).rpc();
  assert.match(bad.result.content[0].text, /output schema/);
  assert.doesNotMatch(JSON.stringify(bad), /private-/);
  assert.equal(warning.mock.callCount(), 0);
  const excessive = run(84_000);
  const reply = await excessive.rpc();
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /validation exceeded its work limit/);
  assert.doesNotMatch(JSON.stringify(reply), /private-copy|structuredContent/);
  assert.deepEqual(excessive.calls, [false]);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(warning.mock.calls[0].arguments, ['[agentgate] tool quote: output validation exceeded its work limit']);
});

test('error paths and tools without an output contract keep their previous result shapes', async () => {
  const error = { content: [{ type: 'text', text: 'Sold out' }], isError: true };
  assert.deepEqual((await fixture(error).rpc()).result, error);
  const rpcError = { code: -32042, message: 'Requires payment' };
  assert.deepEqual((await fixture({ content: [], error: rpcError }).rpc()).error, rpcError);
  const { rpc } = fixture(undefined, { mcp: { tools: [{ ...tool, outputSchema: undefined, handler: () => ({ content: [] }) }] } });
  assert.deepEqual((await rpc()).result, { content: [] });
});

test('official v1 client can read approvals and structured errors after learning the success schema', async () => {
  let executions = 0;
  const { gateway } = fixture(undefined, {
    auth: { keys: [{ key: 'demo', name: 'customer' }] },
    approvals: {
      require: ['review'], allowAnonymousDecisions: true,
      channels: [{ name: 'demo', deliver: () => ({ content: [{ type: 'text', text: 'Review this quote.' }] }) }],
    },
    mcp: { tools: [
      tool,
      { ...tool, name: 'review', handler() { executions++; return quote(2000); } },
      { ...tool, name: 'sold_out', handler: () => ({
        content: [{ type: 'text', text: 'Sold out' }], isError: true,
        structuredContent: { reason: 'sold_out' }, _meta: { trace: 42 },
      }) },
    ] },
  });
  const client = new Client({ name: 'output-check', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(site.url + '/mcp'), {
    requestInit: { headers: { 'x-api-key': 'demo' } },
    fetch: (input, init) => gateway.handle(new Request(input, init)),
  });
  const key = 'io.github.bdbrown4.agentgate/errorData';
  try {
    await client.connect(transport);
    await client.listTools();
    const call = (name: string) => client.callTool({ name, arguments: {} });
    assert.deepEqual((await call('quote')).structuredContent, { total: 2000 });
    const sold = await call('sold_out');
    assert.equal(sold.isError, true);
    assert.equal(sold.structuredContent, undefined);
    assert.deepEqual(sold._meta, { trace: 42, [key]: { reason: 'sold_out' } });
    const pending = await call('review');
    assert.equal(pending.isError, true);
    const notice = (pending._meta?.[key] as { approval: { url: string; status: string } }).approval;
    assert.equal(notice.status, 'pending');
    await gateway.handle(new Request(notice.url, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=deny',
    }));
    const denied = await call('review');
    assert.equal(denied.isError, true);
    assert.equal((denied._meta?.[key] as { approval: { status: string } }).approval.status, 'denied');
    assert.equal(executions, 0);
  } finally {
    await client.close();
  }
});
