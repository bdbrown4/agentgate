import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { A2ATask } from '../src/surfaces/a2a.ts';

const now = () => new Date().toISOString();

const task = (id: string, state = 'working'): A2ATask => ({
  kind: 'task',
  id,
  status: { state: state as A2ATask['status']['state'], timestamp: now() },
});

function makeGateway(a2a: Record<string, unknown> = {}) {
  return createAgentGateway({
    site: { name: 'Task Co', url: 'https://task.example' },
    a2a: { onMessage: () => task('task-1'), ...a2a },
  });
}

const post = (gw: ReturnType<typeof makeGateway>, body: unknown) =>
  gw.handle(new Request('https://task.example/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

const send = {
  jsonrpc: '2.0', id: 1, method: 'message/send',
  params: { message: { role: 'user', parts: [{ kind: 'text', text: 'do it' }] } },
};

const rpc = (id: number, method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id, method, params });

test('the agent card advertises streaming', async () => {
  const card = await (await makeGateway().handle(new Request('https://task.example/.well-known/agent-card.json'))).json();
  assert.equal(card.capabilities.streaming, true);
  assert.equal(card.capabilities.pushNotifications, false);
});

test('a Task returned by message/send is persisted and retrievable', async () => {
  const gw = makeGateway();
  await post(gw, send);
  const got = await (await post(gw, rpc(2, 'tasks/get', { id: 'task-1' }))).json();
  assert.equal(got.result.status.state, 'working');
});

test('tasks/get for an unknown task is -32001', async () => {
  const body = await (await post(makeGateway(), rpc(3, 'tasks/get', { id: 'nope' }))).json();
  assert.equal(body.error.code, -32001);
});

test('tasks/cancel cancels a working task and refuses a finished one', async () => {
  const gw = makeGateway();
  await post(gw, send);

  const canceled = await (await post(gw, rpc(4, 'tasks/cancel', { id: 'task-1' }))).json();
  assert.equal(canceled.result.status.state, 'canceled');

  const again = await (await post(gw, rpc(5, 'tasks/cancel', { id: 'task-1' }))).json();
  assert.equal(again.error.code, -32002);

  const got = await (await post(gw, rpc(6, 'tasks/get', { id: 'task-1' }))).json();
  assert.equal(got.result.status.state, 'canceled');
});

test('a custom task store is used instead of memory', async () => {
  const saved: A2ATask[] = [];
  const gw = makeGateway({ store: { get: (id: string) => saved.find((t) => t.id === id), set: (t: A2ATask) => { saved.push(t); } } });
  await post(gw, send);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'task-1');
});

test('message/stream streams an async handler event by event', async () => {
  const gw = makeGateway({
    onMessage: async function* () {
      yield task('task-2');
      yield { kind: 'status-update', taskId: 'task-2', status: { state: 'completed', timestamp: now() }, final: true };
    },
  });
  const res = await post(gw, { ...send, method: 'message/stream' });
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const events = (await res.text()).trim().split('\n\n').map((block) => JSON.parse(block.replace(/^data: /, '')));
  assert.equal(events.length, 2);
  assert.equal(events[0].id, 1);
  assert.equal(events[0].result.kind, 'task');
  assert.equal(events[1].result.kind, 'status-update');
});

test('the final status update lands in the task store', async () => {
  const gw = makeGateway({
    onMessage: async function* () {
      yield task('task-3');
      yield { kind: 'status-update', taskId: 'task-3', status: { state: 'completed', timestamp: now() }, final: true };
    },
  });
  await (await post(gw, { ...send, method: 'message/stream' })).text();
  const got = await (await post(gw, rpc(9, 'tasks/get', { id: 'task-3' }))).json();
  assert.equal(got.result.status.state, 'completed');
});

test('message/stream with a plain result sends a single event', async () => {
  const gw = makeGateway({
    onMessage: () => ({ kind: 'message', messageId: 'm1', role: 'agent', parts: [{ kind: 'text', text: 'hi' }] }),
  });
  const res = await post(gw, { ...send, method: 'message/stream' });
  const events = (await res.text()).trim().split('\n\n').map((block) => JSON.parse(block.replace(/^data: /, '')));
  assert.equal(events.length, 1);
  assert.equal(events[0].result.kind, 'message');
});

test('naming someone else\'s taskId in a message cannot take the task over', async () => {
  const gw = createAgentGateway({
    site: { name: 'Task Co', url: 'https://task.example' },
    auth: { required: true, keys: [
      { key: 'alice-key', name: 'alice', scopes: ['*'] },
      { key: 'eve-key', name: 'eve', scopes: ['*'] },
    ] },
    a2a: { onMessage: () => task('task-1') },
  });
  const as = (who: string, body: unknown) => gw.handle(new Request('https://task.example/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
    body: JSON.stringify(body),
  }));

  // Alice creates task-1 and becomes its owner.
  await as('alice-key', send);

  // Eve names Alice's taskId in a message: refused, and not handed over.
  const eve = await (await as('eve-key', rpc(9, 'message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'mine now' }], taskId: 'task-1' } }))).json();
  assert.equal(eve.error?.code, -32001);

  // Alice still owns it; Eve still cannot read it.
  const alice = await (await as('alice-key', rpc(10, 'tasks/get', { id: 'task-1' }))).json();
  assert.equal(alice.result.id, 'task-1');
  const eveGet = await (await as('eve-key', rpc(11, 'tasks/get', { id: 'task-1' }))).json();
  assert.equal(eveGet.error?.code, -32001);

  // Alice may continue her own task, and it stays hers.
  const cont = await (await as('alice-key', rpc(12, 'message/send', { message: { role: 'user', parts: [{ kind: 'text', text: 'more' }], taskId: 'task-1' } }))).json();
  assert.equal(cont.result.id, 'task-1');
  const steal = await (await as('eve-key', rpc(13, 'tasks/get', { id: 'task-1' }))).json();
  assert.equal(steal.error?.code, -32001);
});

test('a custom onGetTask is gated by task ownership too', async () => {
  const gw = createAgentGateway({
    site: { name: 'Task Co', url: 'https://task.example' },
    auth: { verify: key => ({ id: key, name: 'k-alice', scopes: [], anonymous: false }) },
    a2a: {
      onMessage: () => task('task-1'),
      onGetTask: (id: string) => ({ ...task(id), metadata: { owner: 'k-alice' } }),
    },
  });
  const get = (key: string) => gw.handle(new Request('https://task.example/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task-1' } }),
  }));
  assert.equal((await (await get('k-alice')).json()).result.id, 'task-1');
  const denied = await (await get('k-eve')).json();
  assert.equal(denied.error.code, -32001);
});
