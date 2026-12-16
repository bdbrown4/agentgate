import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { McpTool, McpToolResult } from '../src/surfaces/mcp.ts';

const rpc = async (
  gateway: ReturnType<typeof createAgentGateway>,
  name: string,
  args: unknown,
): Promise<McpToolResult & { jsonRpcError?: string }> => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = await res.json();
  if (body.error) return { content: [{ type: 'text', text: body.error.message }], jsonRpcError: body.error.message };
  return body.result;
};

const chargeTool = (handler: McpTool['handler']): McpTool => ({
  name: 'charge',
  public: true,
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
  handler,
});

// ── Hooks ────────────────────────────────────────────────────────────

test('beforeToolCall can short-circuit a tool call', async () => {
  let ran = false;
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [chargeTool(() => { ran = true; return { content: [{ type: 'text', text: 'charged' }] }; })] },
    hooks: { beforeToolCall: () => ({ content: [{ type: 'text', text: 'served from cache' }] }) },
  });
  const out = await rpc(gateway, 'charge', { amount: 5 });
  assert.equal(out.content[0].text, 'served from cache');
  assert.equal(ran, false);
});

test('afterToolCall can transform a result', async () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [chargeTool(() => ({ content: [{ type: 'text', text: 'charged' }] }))] },
    hooks: {
      afterToolCall: (_ctx, result) => ({ ...result, content: [...result.content, { type: 'text', text: 'audited' }] }),
    },
  });
  const out = await rpc(gateway, 'charge', { amount: 5 });
  assert.deepEqual(out.content.map((block) => block.text), ['charged', 'audited']);
});

test('hooks receive the tool name, arguments and principal', async () => {
  const seen: string[] = [];
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [chargeTool(() => ({ content: [{ type: 'text', text: 'ok' }] }))] },
    hooks: {
      beforeToolCall: (ctx) => { seen.push(`before ${ctx.tool} ${(ctx.args as { amount: number }).amount} ${ctx.principal.id}`); },
      afterToolCall: (ctx) => { seen.push(`after ${ctx.tool}`); },
    },
  });
  await rpc(gateway, 'charge', { amount: 7 });
  assert.equal(seen[0]!.startsWith('before charge 7 anon:'), true, `an isolated anonymous id, got ${seen[0]}`);
  assert.deepEqual(seen.slice(1), ['after charge']);
});

test('a throwing hook becomes an isError result, not a crash', async () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [chargeTool(() => ({ content: [{ type: 'text', text: 'charged' }] }))] },
    hooks: { beforeToolCall: () => { throw new Error('policy service down'); } },
  });
  const out = await rpc(gateway, 'charge', { amount: 5 });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text ?? '', /policy service down|Hook failed/);
});

// ── ToolProvider ────────────────────────────────────────────────────

test('gateway.tools is a live read-only provider, not a snapshot', () => {
  const gateway = createAgentGateway({
    site: { name: 'X', url: 'https://x.example' },
    mcp: { tools: [chargeTool(() => ({ content: [] }))] },
  });
  assert.ok(gateway.tools.has('charge'));
  assert.equal(gateway.tools.get('charge')?.name, 'charge');
  assert.equal(gateway.tools.list().length, 1);
  const revision = gateway.tools.revision;

  gateway.use({
    name: 'more',
    setup: (api) => api.tool({ name: 'refund', public: true, inputSchema: { type: 'object' }, handler: () => ({ content: [] }) }),
  });

  assert.ok(gateway.tools.has('refund'));
  assert.equal(gateway.tools.list().length, 2);
  assert.ok(gateway.tools.revision > revision);
  // The provider is the view; registering stays behind the plugin API at the type level.
  assert.equal('register' in (gateway.tools as unknown as Record<string, unknown>), false);
});
