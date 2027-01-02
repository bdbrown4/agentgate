import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, type AgentGateway } from '../src/gateway.ts';
import { createFederatedGateway, type FederatedA2A } from '../src/federation/index.ts';
import { MemoryStore } from '../src/state.ts';
import { createStateTaskStore } from '../src/surfaces/a2a.ts';
import type { GatewayOptions } from '../src/types.ts';

const site = { name: 'Bakery', url: 'https://shop.example' };
const inventory = { name: 'Inventory', url: 'https://inventory.example' };
const skill = { id: 'plan', name: 'Plan', description: 'Plan a pickup', tags: ['pickup'] };
const selector = { 'agentgate.skill': 'pickup__plan' };
const message = { kind: 'message', role: 'user', messageId: 'request', parts: [{ kind: 'text', text: 'Friday' }] };
const answer = { kind: 'message', role: 'agent', messageId: 'response', parts: [{ kind: 'text', text: 'Ready' }] };

async function request(gateway: AgentGateway, method: string, params: object, key?: string, modern = false) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (key) headers.set('x-api-key', key);
  if (modern) headers.set('a2a-version', '1.0');
  const response = await gateway.handle(new Request(site.url + '/a2a', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  return await response.json() as any;
}

function service(a2a: GatewayOptions['a2a'], options: Partial<FederatedA2A> = {}) {
  const peer = createAgentGateway({
    site: inventory,
    a2a: { skills: [skill, { ...skill, id: 'other' }], ...a2a },
  });
  const calls: Request[] = [];
  const source: FederatedA2A = {
    public: true, namespace: 'pickup', url: inventory.url + '/a2a', skills: ['plan'],
    fetch: async (url, init) => {
      const req = new Request(url, init);
      calls.push(req.clone());
      return peer.handle(req);
    },
    ...options,
  };
  return { calls, source };
}

test('remote display metadata is normalized before publishing the selected A2A skill', async () => {
  const { source } = service({ skills: [{
    ...skill, name: 'Bakery\u0000 \r\n' + 'b'.repeat(270),
    description: 'Oven\u2028\u2029\u202e' + 'x'.repeat(2060),
    tags: Array(33).fill('a\n' + 'k'.repeat(130)),
  }] });
  const gateway = await createFederatedGateway({ site }, { a2a: [source] });
  const card = await (await gateway.handle(new Request(site.url + '/.well-known/agent-card.json'))).json();
  const [published] = card.skills;
  assert.equal(published.name, 'Bakery ' + 'b'.repeat(246));
  assert.match(published.description, /Oven x{2041}$/);
  assert.deepEqual(published.tags, Array(32).fill('a ' + 'k'.repeat(126)));
});

for (const version of ['0.3', '1.0'] as const) {
  test('A2A ' + version + ' rejects malformed task artifacts before binding a task or context', async () => {
    const state = new MemoryStore();
    const valid = { artifactId: 'a1', parts: [version === '1.0' ? { text: 'Done' } : { kind: 'text', text: 'Done' }] };
    let artifact: unknown;
    const { source } = service({}, {
      version,
      async fetch(url, init) {
        const incoming = new Request(url, init);
        if (incoming.method === 'GET') return Response.json({ skills: [skill] });
        const { id } = await incoming.json();
        const task = {
          id: 'remote', contextId: 'private-context', kind: 'task',
          status: { state: version === '1.0' ? 'TASK_STATE_WORKING' : 'working' },
          artifacts: [artifact],
        };
        return Response.json({ jsonrpc: '2.0', id, result: version === '1.0' ? { task } : task });
      },
    });
    const gateway = await createFederatedGateway({ site, state }, { a2a: [source] });
    for (artifact of [
      { ...valid, parts: 'private upstream text' }, { ...valid, parts: [null, 'bad-part'] },
      { ...valid, parts: [{ kind: false }] }, { ...valid, artifactId: 42 },
      { ...valid, name: {} }, { ...valid, description: [] },
    ]) {
      const reply = await request(gateway, 'message/send', { message: { ...message, metadata: selector } });
      assert.equal(reply.error?.code, -32603);
      assert.doesNotMatch(JSON.stringify(reply), /private/);
      assert.deepEqual(await state.list('federation:a2a:'), []);
    }
  });

  test('federated A2A ' + version + ' imports selected skills and routes only explicit requests', async () => {
    const { calls, source } = service({
      onMessage(incoming, ctx) {
        assert.equal(incoming.parts[0].text, 'Friday');
        assert.deepEqual(incoming.metadata, { locale: 'en' });
        assert.deepEqual(ctx.acceptedOutputModes, ['text/plain']);
        return answer;
      },
    }, { version, headers: () => ({ 'x-service': 'configured' }) });
    let local = 0;
    const gateway = await createFederatedGateway({
      site, auth: { keys: [{ key: 'client' }] },
      a2a: { skills: [skill], onMessage() { local++; return answer; } },
    }, { a2a: [source] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, inventory.url + '/.well-known/agent-card.json');
    assert.equal(calls[0].headers.get('a2a-version'), version);
    const card = await (await gateway.handle(new Request(site.url + '/.well-known/agent-card.json'))).json() as any;
    assert.deepEqual(card.skills.map((s: any) => s.id), ['plan', 'pickup__plan']);
    assert.match(card.skills[1].description, /agentgate\.skill.*pickup__plan/);
    assert.deepEqual((await request(gateway, 'message/send', { message })).result, answer);
    assert.equal((await request(gateway, 'message/send', {
      message: { ...message, metadata: { 'agentgate.skill': 'pickup__other' } },
    })).error.code, -32602);
    assert.equal(calls.length, 1);
    assert.equal(local, 1);
    const reply = await request(gateway, 'message/send', {
      message: { ...message, metadata: { ...selector, owner: 'untrusted', locale: 'en' } },
      configuration: { acceptedOutputModes: ['text/plain'] },
    }, 'client');
    assert.deepEqual(reply.result, answer);
    assert.equal(calls[1].headers.get('x-api-key'), null);
    assert.equal(calls[1].headers.get('x-service'), 'configured');
    assert.equal(calls[1].url, source.url);
    const body = await calls[1].json() as any;
    assert.equal(body.method, version === '1.0' ? 'SendMessage' : 'message/send');
    assert.equal(local, 1);
  });

  test('federated A2A ' + version + ' keeps tasks private across clients, workers and protocol revisions', async () => {
    const store = new MemoryStore();
    const task = {
      id: 'remote-task-id', contextId: 'remote-context-id', kind: 'task', status: { state: 'input-required', message: answer },
      history: [message], artifacts: [{ artifactId: 'a1', parts: [{ kind: 'text', text: 'schedule' }] }],
    };
    let started = false;
    const { source, calls } = service({
      onMessage(incoming) {
        if (started) {
          assert.equal(incoming.taskId, task.id);
          assert.equal(incoming.contextId, task.contextId);
        }
        started = true;
        return task;
      },
    }, { version, public: undefined, scopes: ['plan'] });
    const worker = () => createFederatedGateway({
      site, state: store, auth: { keys: [
        { name: 'customer', key: 'client-A', scopes: ['plan'] },
        { name: 'customer', key: 'client-B', scopes: ['plan'] },
        { key: 'other', scopes: ['shop'] },
      ] },
    }, { a2a: [source] });
    const first = await worker();
    const second = await worker();
    const send = { message: { ...message, metadata: selector } };
    const card = await (await first.handle(new Request(site.url + '/.well-known/agent-card.json'))).json() as any;
    assert.deepEqual(card.skills, []);
    assert.equal((await request(first, 'message/send', send, 'other')).error.code, -32600);
    assert.equal((await request(first, 'message/send', send)).error.code, -32600);
    const startedTask = (await request(first, 'message/send', send, 'client-A')).result;
    const { id, contextId } = startedTask;
    assert.equal(startedTask.status.state, 'input-required');
    assert.equal(startedTask.status.message.taskId, id);
    assert.equal(startedTask.history[0].contextId, contextId);
    assert.equal(startedTask.artifacts[0].parts[0].kind, 'text');
    assert.doesNotMatch(JSON.stringify(startedTask), /remote-task-id|remote-context-id/);
    const before = calls.length;
    for (const key of ['client-B', undefined]) {
      for (const method of ['tasks/get', 'tasks/cancel']) {
        assert.equal((await request(second, method, { id }, key)).error.code, -32001);
      }
      assert.equal((await request(second, 'message/send', { message: { ...message, taskId: id } }, key)).error.code, -32001);
      assert.equal((await request(second, 'message/send', { message: { ...message, contextId } }, key)).error.code, -32001);
    }
    for (const fields of [{ taskId: task.id }, { contextId: task.contextId }]) {
      assert.equal((await request(second, 'message/send', {
        message: { ...send.message, ...fields },
      }, 'client-A')).error.code, fields.taskId ? -32001 : -32602);
    }
    assert.equal(calls.length, before);
    const continued = await request(second, 'message/send', { message: { ...message, taskId: id, contextId } }, 'client-A');
    assert.deepEqual(continued.result, startedTask);
    const modern = await request(first, 'GetTask', { id }, 'client-A', true);
    assert.equal(modern.result.status.state, 'TASK_STATE_INPUT_REQUIRED');
    assert.equal(modern.result.id, id);
    const canceled = await request(second, 'tasks/cancel', { id }, 'client-A');
    assert.equal(canceled.result.status.state, 'canceled');
    assert.equal(canceled.result.id, id);
    store.dispose();
  });
}

test('federated A2A preserves the native task store and custom handlers', async () => {
  const { source, calls } = service({ onMessage: () => answer });
  const job = { id: 'local', kind: 'task', status: { state: 'working' }, history: [message, answer] };
  const native = await createFederatedGateway({ site, a2a: { onMessage: () => job } }, { a2a: [source] });
  assert.deepEqual((await request(native, 'message/send', { message })).result, job);
  assert.deepEqual((await request(native, 'tasks/get', { id: job.id, historyLength: 1 })).result.history, [answer]);
  assert.equal((await request(native, 'tasks/cancel', { id: job.id })).result.status.state, 'canceled');
  const custom = await createFederatedGateway({ site, a2a: {
    onGetTask: id => ({ ...job, id }), onCancelTask: id => ({ ...job, id, status: { state: 'rejected' } }),
  } }, { a2a: [source] });
  assert.equal((await request(custom, 'tasks/get', { id: 'custom' })).result.id, 'custom');
  assert.equal((await request(custom, 'tasks/cancel', { id: 'custom' })).result.status.state, 'rejected');
  assert.equal(calls.length, 2);
});

test('federated A2A rejects absent or ambiguous skills and does not retry failed messages', async () => {
  for (const skills of [[], [skill, skill]]) {
    const { source } = service({}, { fetch: async () => Response.json({ skills }) });
    await assert.rejects(createFederatedGateway({ site }, { a2a: [source] }), /matching skill/);
  }
  const { source, calls } = service({});
  const gateway = await createFederatedGateway({ site, exposeErrors: true }, { a2a: [source] });
  const reply = await request(gateway, 'message/send', { message: { ...message, metadata: selector } });
  assert.equal(reply.error.code, -32603);
  assert.equal(reply.error.message, 'The remote agent could not complete this request.');
  assert.equal(calls.length, 2);
});

test('an opaque context can continue only against its original route until expiration', async () => {
  let now = 0;
  const state = new MemoryStore({ now: () => now, pruneIntervalMs: 0 });
  const seen: (string | undefined)[] = [];
  const { source } = service({
    onMessage(incoming) {
      seen.push(incoming.contextId);
      return { ...answer, contextId: 'upstream' };
    },
  }, { skills: ['plan', 'other'] });
  const gateway = await createFederatedGateway({ site, state }, { a2a: [source] });
  const start = await request(gateway, 'message/send', { message: { ...message, metadata: selector } });
  const contextId = start.result.contextId;
  assert.ok(contextId && contextId !== 'upstream');
  const next = { ...message, contextId };
  assert.equal((await request(gateway, 'message/send', {
    message: { ...next, metadata: { 'agentgate.skill': 'pickup__other' } },
  })).error.code, -32602);
  assert.equal((await request(gateway, 'message/send', { message: next })).result.contextId, contextId);
  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal((await request(gateway, 'message/send', { message: next })).error.code, -32001);
  assert.deepEqual(seen, [undefined, 'upstream']);
  state.dispose();
});


test('A2A canonical bindings survive an origin-only URL and older unnormalized records', async () => {
  const state = new MemoryStore();
  const auth = { keys: [{ key: 'local-owner' }] };
  const verbs: string[] = [];
  const source: FederatedA2A = {
    namespace: 'pickup', url: 'https://INVENTORY.example:443', public: true, skills: ['plan'], version: '1.0',
    async fetch(url, init) {
      const incoming = new Request(url, init);
      if (incoming.method === 'GET') return Response.json({ skills: [skill] });
      const { method, id } = await incoming.json();
      verbs.push(method);
      const task = {
        id: 'remote', status: { state: 'TASK_STATE_WORKING' }, history: null, artifacts: null,
        contextId: null, metadata: { owner: 'not-our-identity' },
      };
      return Response.json({ jsonrpc: '2.0', id, result: method === 'SendMessage' ? { task, message: null } : task });
    },
  };
  const replica = () => createFederatedGateway({ site, state, auth }, { a2a: [source] });
  const first = await replica();
  const second = await replica();
  const input = { message: { ...message, metadata: selector, contextId: null } };
  const initial = (await request(first, 'message/send', input, 'local-owner')).result;
  assert.match(initial.metadata.owner, /^key:/);
  const key = 'federation:a2a:' + site.url + '/a2a:' + initial.id;
  const binding = await state.get<{ endpoint: string }>(key);
  assert.equal(binding?.endpoint, inventory.url + '/');
  await state.set(key, { ...binding, endpoint: source.url });
  const found = (await request(second, 'tasks/get', { id: initial.id }, 'local-owner')).result;
  assert.deepEqual(found, initial);
  const continued = await request(second, 'message/send', { message: { ...message, taskId: initial.id } }, 'local-owner');
  assert.deepEqual(continued.result, initial);
  await state.set(key, { ...binding, endpoint: inventory.url + '/other' });
  assert.equal((await request(second, 'tasks/get', { id: initial.id }, 'local-owner')).error.code, -32001);
  assert.deepEqual(verbs, ['SendMessage', 'GetTask', 'GetTask', 'SendMessage']);
  state.dispose();
});


test('a cached terminal task still requires current delegated access', async () => {
  const state = new MemoryStore();
  const { source, calls } = service({
    onMessage: () => ({ kind: 'task', id: 'private', status: { state: 'completed' } }),
  });
  const auth = { keys: [{ key: 'fixture', scopes: ['read'] }] };
  const worker = (config: FederatedA2A) => createFederatedGateway({
    site, state, auth, a2a: { store: createStateTaskStore(state) },
  }, { a2a: [config] });
  const first = await worker(source);
  const task = (await request(first, 'message/send', { message: { ...message, metadata: selector } }, 'fixture')).result;
  assert.equal(task.status.state, 'completed');
  for (const changed of [{ ...source, url: inventory.url + '/other' },
    { ...source, public: undefined, scopes: ['another'] }]) {
    const second = await worker(changed);
    for (const verb of ['tasks/get', 'tasks/cancel']) {
      const reply = await request(second, verb, { id: task.id }, 'fixture');
      assert.equal(reply.error.code, -32001);
    }
  }
  const disabled = createAgentGateway({ site, state, auth, a2a: { store: createStateTaskStore(state) } });
  for (const verb of ['tasks/get', 'tasks/cancel']) {
    assert.equal((await request(disabled, verb, { id: task.id }, 'fixture')).error.code, -32001);
  }
  const continued = await request(disabled, 'message/send', { message: { ...message, taskId: task.id } }, 'fixture');
  assert.equal(continued.error.code, -32001);
  assert.equal(calls.filter(req => req.method === 'POST').length, 1);
  state.dispose();
});
