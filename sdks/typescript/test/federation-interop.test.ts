import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  createAgentGateway, nodeHandler, type AgentGateway, type ApprovalRequest, type AuditEvent,
  type GatewayOptions, type McpTool,
} from '../src/index.ts';
import { createFederatedGateway } from '../src/federation/index.ts';

const site = { name: 'Bakery', url: 'https://bakery.example' };

// Each upstream runs on its own loopback port. Never replace fetch or share a registry.
async function serve(t: TestContext, options: Omit<GatewayOptions, 'site'>) {
  const server = createServer();
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const gateway = createAgentGateway({ site: { name: 'Upstream', url }, ...options });
  server.on('request', nodeHandler(gateway));
  return url;
}

async function rpc(gateway: AgentGateway, path: '/mcp' | '/a2a', method: string, params: object, headers = {}, expectedError?: number) {
  const response = await gateway.handle(new Request(site.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, 1);
  if (expectedError !== undefined) {
    assert.equal(body.error?.code, expectedError);
    return body.error;
  }
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}

const item = { id: 'batard' };
const lookupInput = {
  type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
} as const;
const toolNames = (tools: { name: string }[]) => tools.map(tool => tool.name).sort();
const skillIds = (skills: { id: string }[]) => skills.map(skill => skill.id).sort();

test('both MCP revisions expose selected tools from two servers alongside local checkout', async t => {
  const calls: string[] = [];
  const inventory = (location: string) => serve(t, {
    mcp: {
      tools: [{
        name: 'lookup', public: true, title: 'Availability', description: 'Check stock',
        annotations: { readOnlyHint: true }, inputSchema: lookupInput,
        outputSchema: { type: 'object', properties: { location: { type: 'string' } }, required: ['location'] },
        handler({ id }: { id: string }) {
          calls.push(location + ':' + id);
          return { content: [{ type: 'text', text: location }], structuredContent: { location } };
        },
      }, {
        name: 'prepare_checkout', public: true, inputSchema: lookupInput,
        handler() { throw new Error('Offered upstream but never selected'); },
      }],
    },
  });
  const warehouse = await inventory('warehouse');
  const counter = await inventory('counter');
  const annotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
  const gateway = await createFederatedGateway({
    site,
    mcp: { tools: [{
      name: 'prepare_checkout', public: true, inputSchema: lookupInput,
      handler() { return { content: [{ type: 'text', text: 'Local review only' }] }; },
    }] },
  }, {
    mcp: [
      { namespace: 'warehouse', url: warehouse + '/mcp', allowLoopback: true,
        protocolVersion: '2025-11-25', tools: { lookup: { public: true, annotations } } },
      { namespace: 'counter', url: counter + '/mcp', allowLoopback: true,
        protocolVersion: '2026-07-28', tools: { lookup: { public: true } } },
    ],
  });

  const { tools } = await rpc(gateway, '/mcp', 'tools/list', {});
  const card = await (await gateway.handle(new Request(site.url + '/.well-known/mcp-server-card.json'))).json();
  assert.deepEqual(toolNames(tools), ['counter__lookup', 'prepare_checkout', 'warehouse__lookup']);
  assert.deepEqual(card.tools, tools);
  assert.equal(card.transport.url, site.url + '/mcp');
  const script = await (await gateway.handle(new Request(site.url + '/webmcp.js'))).text();
  assert.match(script, /warehouse__lookup/);
  assert.match(script, /"readOnlyHint":false/);
  assert.doesNotMatch(script, /"readOnlyHint":true/);
  assert.doesNotMatch(script, /__prepare_checkout/);
  assert.deepEqual(calls, [], 'startup and discovery must not run a business tool');

  const call = (name: string) => rpc(gateway, '/mcp', 'tools/call', { name, arguments: item });
  assert.equal((await call('prepare_checkout')).content[0].text, 'Local review only');
  for (const location of ['counter', 'warehouse']) {
    const name = location + '__lookup';
    const tool = tools.find((entry: McpTool) => entry.name === name);
    assert.equal(tool.title, 'Availability');
    assert.deepEqual(tool.annotations, location === 'warehouse' ? annotations : undefined);
    assert.deepEqual(tool.inputSchema, lookupInput);
    assert.deepEqual((await call(name)).structuredContent, { location });
  }
  assert.deepEqual(calls, ['counter:batard', 'warehouse:batard']);
});

test('local scopes, human approval, audit and request quotas govern remote MCP execution', async t => {
  const events: AuditEvent[] = [];
  const approvals: ApprovalRequest[] = [];
  const executions: string[] = [];
  const remote = await serve(t, {
    auth: { required: true, keys: [{ key: 'fixture-upstream', name: 'storefront' }] },
    mcp: { tools: [{
      name: 'reserve', public: true, inputSchema: lookupInput,
      handler(_args, { principal }) {
        executions.push(principal.name);
        return { content: [{ type: 'text', text: 'Reserved in fixture' }] };
      },
    }] },
  });
  const gateway = await createFederatedGateway({
    site,
    auth: { keys: [{ key: 'fixture-shopper', name: 'shopper', scopes: ['reserve'] }] },
    approvals: { onRequest: request => { approvals.push(request); } },
    onEvent: event => { events.push(event); },
    rateLimit: { max: 3, windowMs: 60_000 },
  }, {
    mcp: [{ namespace: 'stock', url: remote + '/mcp', allowLoopback: true,
      headers: () => ({ authorization: 'Bearer fixture-upstream' }),
      tools: { reserve: { scopes: ['reserve'], requiresApproval: true } } }],
  });
  const name = 'stock__reserve';
  const headers = { authorization: 'Bearer fixture-shopper' };
  const params = { name, arguments: item };
  assert.deepEqual((await rpc(gateway, '/mcp', 'tools/list', {})).tools, []);
  assert.match((await rpc(gateway, '/mcp', 'tools/call', params, {}, -32602)).message, /Unknown tool/);
  assert.equal(approvals.length, 0);
  assert.deepEqual(toolNames((await rpc(gateway, '/mcp', 'tools/list', {}, headers)).tools), [name]);
  assert.ok((await rpc(gateway, '/mcp', 'tools/call', params, headers)).isError);
  assert.deepEqual(executions, []);
  assert.equal(approvals[0].tool, name);
  assert.equal(approvals[0].principal.name, 'shopper');
  await gateway.approvals!.decide(approvals[0].id, 'approve', { id: 'human', name: 'human' });
  const reply = await rpc(gateway, '/mcp', 'tools/call', params, headers);
  assert.equal(reply.content[0].text, 'Reserved in fixture');
  const limited = await gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params }),
  }));
  assert.equal(limited.status, 429);
  assert.equal(approvals.length, 1);
  assert.deepEqual(executions, ['storefront']);
  assert.ok(events.some(e => e.type === 'approval' && e.tool === name && e.ok));
  assert.deepEqual(events.filter(e => e.type === 'tool_call' && e.tool === name).map(e => e.ok), [false, false, true]);
  assert.doesNotMatch(JSON.stringify(events), /fixture-shopper|fixture-upstream|batard/);
});

test('A2A routes only selected skills across revisions and keeps ordinary messages local', async t => {
  const calls: string[] = [];
  const skill = { id: 'pickup', name: 'Pickup', description: 'Suggest a date', tags: ['pickup'] };
  const reply = (text: string) => ({
    kind: 'message', role: 'agent', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text }],
  });
  const planner = (name: string) => serve(t, {
    a2a: {
      public: true, skills: [skill, { ...skill, id: 'other' }],
      onMessage(message) {
        calls.push(name);
        return reply(name + ' received ' + message.parts[0].text);
      },
    },
  });
  const east = await planner('east');
  const west = await planner('west');
  const gateway = await createFederatedGateway({
    site,
    a2a: {
      public: true, skills: [skill],
      onMessage() { calls.push('bakery'); return reply('Local pickup'); },
    },
  }, {
    a2a: [
      { namespace: 'east', url: east + '/a2a', allowLoopback: true, version: '0.3', skills: ['pickup'], public: true },
      { namespace: 'west', url: west + '/a2a', allowLoopback: true, version: '1.0', skills: ['pickup'], public: true },
    ],
  });
  for (const version of ['0.3', '1.0']) {
    const response = await gateway.handle(new Request(site.url + '/.well-known/agent-card.json', {
      headers: { 'A2A-Version': version },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(skillIds((await response.json()).skills), ['east__pickup', 'pickup', 'west__pickup']);
  }
  assert.deepEqual(calls, []);
  const message = { kind: 'message', role: 'user', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text: 'Friday' }] };
  const local = await rpc(gateway, '/a2a', 'message/send', { message });
  assert.equal(local.parts[0].text, 'Local pickup');
  const westReply = await rpc(gateway, '/a2a', 'message/send', {
    message: { ...message, messageId: crypto.randomUUID(), metadata: { 'agentgate.skill': 'west__pickup' } },
  });
  assert.equal(westReply.parts[0].text, 'west received Friday');
  const eastReply = await rpc(gateway, '/a2a', 'SendMessage', {
    message: {
      messageId: crypto.randomUUID(), role: 'ROLE_USER', parts: [{ text: 'Monday' }],
      metadata: { 'agentgate.skill': 'east__pickup' },
    },
  }, { 'A2A-Version': '1.0' });
  assert.equal(eastReply.message.parts[0].text, 'east received Monday');
  assert.deepEqual(calls, ['bakery', 'west', 'east']);
});

test('combined gateway routes A2A task lookups and cancellation independently of native tasks and MCP', async t => {
  // The upstream and the bakery happen to allocate identical task and context IDs.
  const task = () => ({ kind: 'task', id: 'task-1', contextId: 'context-1', status: { state: 'working' } });
  const service = await serve(t, {
    mcp: { tools: [{
      name: 'hours', public: true, inputSchema: { type: 'object' },
      handler: () => ({ content: [{ type: 'text', text: 'Friday afternoon' }] }),
    }] },
    a2a: {
      public: true, skills: [{ id: 'plan', name: 'Plan', description: 'Plan a pickup' }],
      onMessage: task,
    },
  });
  const gateway = await createFederatedGateway({
    site, a2a: { public: true, onMessage: task },
  }, {
    mcp: [{ namespace: 'store', url: service + '/mcp', allowLoopback: true, tools: { hours: { public: true } } }],
    a2a: [{ namespace: 'planner', url: service + '/a2a', allowLoopback: true, skills: ['plan'], public: true, version: '1.0' }],
  });
  const a2a = (method: string, params: object) => rpc(gateway, '/a2a', method, params);
  const send = (metadata: object) => a2a('message/send', { message: {
    kind: 'message', role: 'user', messageId: crypto.randomUUID(), parts: [{ kind: 'text', text: 'Friday' }], metadata,
  } });
  const native = await send({});
  const delegated = await send({ 'agentgate.skill': 'planner__plan' });
  assert.equal(native.id, 'task-1');
  assert.notEqual(delegated.id, native.id);
  assert.notEqual(delegated.contextId, native.contextId);
  const id = delegated.id;
  const current = await a2a('tasks/get', { id });
  assert.equal(current.id, id);
  assert.equal(current.status.state, 'working');
  const hours = await rpc(gateway, '/mcp', 'tools/call', { name: 'store__hours', arguments: {} });
  assert.equal(hours.content[0].text, 'Friday afternoon');
  assert.equal((await a2a('tasks/cancel', { id })).status.state, 'canceled');
  assert.equal((await a2a('tasks/get', { id })).status.state, 'canceled');
  assert.equal((await a2a('tasks/get', { id: native.id })).status.state, 'working');
});
