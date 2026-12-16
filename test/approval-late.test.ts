import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway, ConfigurationError } from '../src/gateway.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';

// APPR-late: a tool object registered with the gateway stays live, so a plugin
// (or anything else holding it) can change requiresApproval or scopes after the
// gateway validated it. Dispatch must refuse the changed policy - never run the
// handler - and re-registration must be the safe path.

let runs = 0;

const wireTool = (extra: Partial<McpTool> = {}): McpTool => ({
  name: 'wire_money',
  scopes: ['pay:write'],
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  handler: (args: { amount: number }) => {
    runs += 1;
    return { content: [{ type: 'text', text: `sent ${args.amount}` }] };
  },
  ...extra,
});

interface MakeOptions {
  approvals?: boolean;
  exposeErrors?: boolean;
}

const makeGateway = (tools: McpTool[], options: MakeOptions = {}) =>
  createAgentGateway({
    site: { name: 'Late Approvals Inc', url: 'https://late.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['pay:write'] }] },
    mcp: { tools },
    exposeErrors: options.exposeErrors ?? false,
    ...(options.approvals === false
      ? {}
      : { approvals: { require: [], allowAnonymousDecisions: true } }),
  });

const call = (
  gateway: ReturnType<typeof makeGateway>,
  key: string | undefined,
  args: unknown,
  tool = 'wire_money',
) =>
  gateway.handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    }),
  );

const callText = async (
  gateway: ReturnType<typeof makeGateway>,
  key: string | undefined,
  args: unknown,
  tool = 'wire_money',
) => {
  const body = await (await call(gateway, key, args, tool)).json();
  return { text: body.result?.content?.[0]?.text ?? body.error?.message, isError: Boolean(body.result?.isError) };
};

test('APPR-late: flipping requiresApproval ON after registration is refused, handler never runs', async () => {
  runs = 0;
  const tool = wireTool();
  const gateway = makeGateway([tool], { exposeErrors: true });
  // The registry hands out the same live object.
  assert.equal(gateway.registry.tools.get('wire_money'), tool);

  tool.requiresApproval = true;

  const { text, isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.match(text, /changed its approval or scope policy after registration/);
  assert.equal(runs, 0, 'the handler must not run under a policy that was never validated');
});

test('APPR-late: flipping requiresApproval OFF after registration cannot bypass the approval gate', async () => {
  runs = 0;
  const tool = wireTool({ requiresApproval: true });
  const gateway = makeGateway([tool]);

  tool.requiresApproval = false;

  const { isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.equal(runs, 0);
});

test('APPR-late: widening scopes after registration is refused instead of granting access', async () => {
  runs = 0;
  const tool = wireTool({ scopes: ['pay:write'] });
  const gateway = makeGateway([tool], { approvals: false });

  tool.scopes = [];

  const { isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.equal(runs, 0);
});

test('APPR-late: a late plugin registration is snapshotted too, and mutation afterwards is refused', async () => {
  runs = 0;
  const tool = wireTool();
  const gateway = makeGateway([], { approvals: false });
  gateway.use({ name: 'late-plugin', setup: (api) => api.tool(tool) });

  tool.requiresApproval = true;

  const { isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.equal(runs, 0);
});

test('APPR-late: unregister + register is the safe path and re-runs validation', async () => {
  runs = 0;
  const tool = wireTool();
  const gateway = makeGateway([tool]);

  tool.requiresApproval = true;
  assert.equal((await callText(gateway, 'ben-key', { amount: 5 })).isError, true);
  assert.equal(runs, 0);

  // Safe re-registration: the corrected policy goes through validateTool again.
  assert.equal(gateway.registry.tools.unregister('wire_money'), true);
  gateway.registry.tools.register(wireTool({ requiresApproval: true }));

  // Now the approval flow is what answers - not a refusal, and not the handler.
  const gated = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(gated.isError, true);
  assert.match(gated.text, /Approval required/);
  assert.equal(runs, 0);
});

test('APPR-late: registering an approval-requiring tool with no approval service still fails loudly', () => {
  const gateway = makeGateway([], { approvals: false });
  assert.throws(
    () => gateway.registry.tools.register(wireTool({ requiresApproval: true })),
    (error: Error) => error instanceof ConfigurationError && /requires approval/.test(error.message),
  );
});

test('APPR-late: unchanged tools keep running normally', async () => {
  runs = 0;
  const gateway = makeGateway([wireTool()], { approvals: false });
  const { text, isError } = await callText(gateway, 'ben-key', { amount: 7 });
  assert.equal(isError, false);
  assert.equal(text, 'sent 7');
  assert.equal(runs, 1);
});
