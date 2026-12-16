import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { RegistryConflictError } from '../src/registry.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';
import type { AgentSkill } from '../src/surfaces/a2a.ts';

const textTool = (name: string, text = 'ok'): McpTool => ({
  name,
  public: true,
  inputSchema: { type: 'object' },
  handler: () => ({ content: [{ type: 'text', text }] }),
});

const skill = (id: string): AgentSkill => ({ id, name: id, description: `${id} skill` });

const makeGateway = () => createAgentGateway({
  site: { name: 'Plugins Inc', url: 'https://plugins.example' },
  mcp: { tools: [textTool('config_tool')] },
});

const rpc = (gateway: ReturnType<typeof makeGateway>, body: unknown) =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  }));

const toolNames = async (gateway: ReturnType<typeof makeGateway>) => {
  const body = await (await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  return body.result.tools.map((tool: { name: string }) => tool.name);
};

test('use() registers a plugin\'s tools into the live registry', async () => {
  const gateway = makeGateway();
  gateway.use({
    name: 'billing',
    setup(api) {
      api.tool(textTool('charge'));
    },
  });
  assert.deepEqual(await toolNames(gateway), ['config_tool', 'charge']);
  assert.equal(gateway.registry.tools.ownerOf('charge'), 'billing');
});

test('a plain name clash between plugins fails loudly at use()', () => {
  const gateway = makeGateway();
  const plugin = (name: string) => ({ name, setup: (api: { tool: (tool: McpTool) => void }) => api.tool(textTool('lookup')) });
  gateway.use(plugin('alpha'));
  assert.throws(() => gateway.use(plugin('beta')), (err: unknown) => {
    assert.ok(err instanceof RegistryConflictError);
    assert.equal(err.key, 'lookup');
    assert.equal(err.existingOwner, 'alpha');
    assert.equal(err.newOwner, 'beta');
    return true;
  });
});

test('a namespace prefix lets two plugins share a base name', async () => {
  const gateway = makeGateway();
  for (const namespace of ['alpha', 'beta']) {
    gateway.use({
      name: `${namespace}-plugin`,
      namespace,
      setup(api) {
        api.tool(textTool('lookup', `${namespace} says hi`));
      },
    });
  }
  assert.deepEqual(await toolNames(gateway), ['config_tool', 'alpha__lookup', 'beta__lookup']);
  const res = await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'beta__lookup', arguments: {} } });
  const body = await res.json();
  assert.equal(body.result.content[0].text, 'beta says hi');
});

test('registrations made after startup appear on the next request (no snapshot)', async () => {
  const gateway = makeGateway();
  let later: (() => void) | undefined;
  gateway.use({
    name: 'lazy',
    setup(api) {
      later = () => api.tool(textTool('loaded_later'));
    },
  });
  assert.deepEqual(await toolNames(gateway), ['config_tool']);
  later!();
  assert.deepEqual(await toolNames(gateway), ['config_tool', 'loaded_later']);
});

test('plugin skills show up on the A2A agent card', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Plugins Inc', url: 'https://plugins.example' },
    a2a: { skills: [skill('config-skill')] },
  });
  gateway.use({
    name: 'extra-skills',
    namespace: 'extra',
    setup(api) {
      api.skill(skill('summarize'));
    },
  });
  const card = await (await gateway.handle(new Request('https://plugins.example/.well-known/agent-card.json'))).json();
  const ids = card.skills.map((entry: { id: string }) => entry.id);
  assert.deepEqual(ids, ['config-skill', 'extra__summarize']);
});
