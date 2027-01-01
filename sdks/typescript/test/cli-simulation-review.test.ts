import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateGateway } from '../src/cli.ts';
import { createAgentGateway } from '../src/gateway.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';

async function simulate(tool: Partial<McpTool>, hook?: () => never) {
  const output: string[] = [];
  const gateway = createAgentGateway({
    site: { name: 'Simulation fixture', url: 'https://shop.example' },
    mcp: { tools: [{
      public: true, name: 'get_order',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: () => ({ content: [{ type: 'text', text: 'OK' }] }),
      ...tool,
    }] },
    approvals: { require: tool.requiresApproval ? ['get_order'] : [], allowAnonymousDecisions: true },
    a2a: { skills: [], onMessage: () => ({
      kind: 'message', messageId: '1', role: 'agent', parts: [{ kind: 'text', text: 'Hello' }],
    }) },
    ...(hook && { hooks: { beforeToolCall: hook } }),
  });
  const code = await simulateGateway(gateway, {
    write(line: string) { output.push(line); return true; },
  } as unknown as NodeJS.WritableStream);
  return { code, text: output.join('') };
}

test('simulate invokes the configured handler once with required sample arguments', async () => {
  const calls: unknown[] = [];
  const { code, text } = await simulate({
    inputSchema: {
      type: 'object',
      required: ['id', 'quantity', 'slice'],
      properties: {
        id: { type: 'string' }, quantity: { type: 'integer' }, slice: { type: 'boolean' },
        note: { type: 'string' },
      },
    },
    handler(args) {
      calls.push(args);
      return { content: [{ type: 'text', text: 'Received sample' }] };
    },
  });
  assert.equal(code, 0, text);
  assert.deepEqual(calls, [{ id: 'example', quantity: 1, slice: true }]);
});

test('simulate accepts pending approval with and without an output schema and prints no approval URL', async () => {
  let invoked = 0;
  for (const typed of [false, true]) {
    const { code, text } = await simulate({
      requiresApproval: true,
      ...(typed && { outputSchema: { type: 'object' as const } }),
      handler() { invoked++; return { content: [] }; },
    });
    assert.equal(code, 0, text);
    assert.match(text, /ok +MCP tools\/call get_order .*approval pending/);
    assert.doesNotMatch(text, /\/approvals\/|Fix the config/);
  }
  assert.equal(invoked, 0);
});

test('a well-formed tool error for a sample ID is a warning', async () => {
  const { code, text } = await simulate({
    handler: ({ id }) => ({ isError: true, content: [{ type: 'text', text: 'No order ' + id }] }),
  });
  assert.equal(code, 0, text);
  assert.match(text, /warn MCP tools\/call get_order .*No order example/);
  assert.doesNotMatch(text, /Fix the config/);
});

test('simulate still fails on exceptions, invalid outputs and JSON-RPC failures', async t => {
  t.mock.method(console, 'error', () => {});
  function crash(): never { throw new Error('fixture failure'); }
  const runs = [
    await simulate({ handler: crash }),
    await simulate({}, crash),
    await simulate({ outputSchema: { type: 'object' } }),
    await simulate({ handler: () => ({ error: { code: -32000, message: 'RPC error' }, content: [] }) }),
  ];
  for (const { code, text } of runs) {
    assert.equal(code, 1, text);
    assert.match(text, /FAIL MCP tools\/call get_order/);
  }
});
