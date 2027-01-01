import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, type AgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import { createStateTaskStore, type A2ATask } from '../src/surfaces/a2a.ts';
import { messageFromV1, messageToV1 } from '../src/surfaces/a2a-v1.ts';
import type { GatewayOptions } from '../src/types.ts';

const site = { name: 'Jobs', url: 'https://jobs.example' };
const message = { role: 'user', parts: [{ kind: 'text', text: 'hello' }] };
const follow = { message: { ...message, taskId: 'work' } };
const task = (state: A2ATask['status']['state'] = 'working'): A2ATask => ({
  kind: 'task', id: 'work', status: { state, timestamp: new Date().toISOString() },
});
const gateway = (a2a: GatewayOptions['a2a']) => createAgentGateway({ site, a2a });
const version = '1.0';

async function post(g: AgentGateway, method: string, params: object = { message }, headers: HeadersInit = {}) {
  return g.handle(new Request(site.url + '/a2a', { method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
}

async function rpc(...args: Parameters<typeof post>) {
  const doc = await (await post(...args)).json();
  assert.equal(doc.id, 1);
  return doc;
}

async function event(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const next = await reader.read();
  assert.equal(next.done, false);
  const doc = JSON.parse(new TextDecoder().decode(next.value).replace(/^data: /, ''));
  assert.equal(doc.error, undefined);
  return doc.result;
}

function gate() {
  let resolve!: () => void;
  const ready = new Promise<void>(r => { resolve = r; });
  return { ready, resolve };
}

const aborted = (signal: AbortSignal) => signal.aborted ? Promise.resolve()
  : new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));

test('onMessage distinguishes the RPC methods independently of Accept in both wire versions', async () => {
  const calls: (boolean | undefined)[] = [];
  const g = gateway({ onMessage(_, ctx) {
    calls.push(ctx.streaming);
    return { kind: 'message', messageId: 'reply', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] };
  } });
  for (const v1 of [false, true]) {
    const params = { message: v1 ? messageToV1({ ...message, messageId: 'ask' }) : message };
    const headers: Record<string, string> = v1 ? { 'a2a-version': version } : {};
    const sent = await rpc(g, v1 ? 'SendMessage' : 'message/send', params, { ...headers, accept: 'text/event-stream' });
    assert.ok(sent.result);
    const stream = await post(g, v1 ? 'SendStreamingMessage' : 'message/stream', params, headers);
    assert.match(await stream.text(), /"ok"/);
  }
  assert.deepEqual(calls, [false, true, false, true]);
});

test('canceling the first streamed task stops all local handlers and preserves its terminal state', async () => {
  const both = gate();
  let entered = 0;
  let stopped = 0;
  const g = gateway({
    async onMessage(input, ctx) {
      if (!input.taskId) {
        return (async function* () {
          yield task();
          await aborted(ctx.signal);
          ++stopped;
          yield task('completed');
        })();
      }
      if (++entered === 2) both.resolve();
      await aborted(ctx.signal);
      ++stopped;
      return task('completed');
    },
  });
  const reader = (await post(g, 'message/stream')).body!.getReader();
  assert.equal((await event(reader)).id, 'work');
  const sends = [rpc(g, 'message/send', follow), rpc(g, 'message/send', follow)];
  await both.ready;
  const canceled = (await rpc(g, 'tasks/cancel', { id: 'work' })).result;
  assert.equal(canceled.status.state, 'canceled');
  assert.deepEqual(await event(reader), canceled);
  assert.equal((await reader.read()).done, true);
  for (const send of sends) assert.deepEqual((await send).result, canceled);
  assert.equal(stopped, 3);
  assert.deepEqual((await rpc(g, 'tasks/get', { id: 'work' })).result, canceled);
  assert.equal((await rpc(g, 'message/send', follow)).error.code, -32004);
  assert.equal((await rpc(g, 'tasks/cancel', { id: 'work' })).error.code, -32002);
  assert.equal(entered, 2);
});

test('an accepted task survives a reader leaving while an unbound stream is stopped', async () => {
  const proceed = gate();
  const finished = gate();
  let abortedAfterTask = false;
  const g = gateway({
    async *onMessage(_, ctx) {
      yield task();
      await proceed.ready;
      abortedAfterTask = ctx.signal.aborted;
      yield { kind: 'status-update', taskId: 'work', status: task('completed').status };
      finished.resolve();
    },
  });
  const reader = (await post(g, 'message/stream')).body!.getReader();
  assert.equal((await event(reader)).id, 'work');
  await reader.cancel();
  proceed.resolve();
  await finished.ready;
  assert.equal(abortedAfterTask, false);
  assert.equal((await rpc(g, 'tasks/get', { id: 'work' })).result.status.state, 'completed');

  const closed = gate();
  const unbound = gateway({
    async *onMessage(_, ctx) {
      try {
        yield { kind: 'message', role: 'agent', parts: message.parts };
        await aborted(ctx.signal);
      } finally {
        closed.resolve();
      }
    },
  });
  const short = (await post(unbound, 'message/stream')).body!.getReader();
  await event(short);
  await short.cancel();
  await closed.ready;
});

test('another worker cancel wins over a late completion even without local signaling', async () => {
  const state = new MemoryStore();
  const proceed = gate();
  const one = gateway({
    store: createStateTaskStore(state),
    async *onMessage() {
      yield task();
      await proceed.ready;
      yield task('completed');
    },
  });
  const two = gateway({ store: createStateTaskStore(state) });
  const reader = (await post(one, 'message/stream')).body!.getReader();
  await event(reader);
  const canceled = (await rpc(two, 'tasks/cancel', { id: 'work' })).result;
  proceed.resolve();
  assert.equal(canceled.status.state, 'canceled');
  assert.deepEqual(await event(reader), canceled);
  assert.equal((await reader.read()).done, true);
  assert.deepEqual((await rpc(one, 'tasks/get', { id: 'work' })).result, canceled);
  state.dispose();
});

test('a missing task, wrong tenant or a missing scope cannot reach the handler', async () => {
  let count = 0;
  const g = createAgentGateway({
    site,
    auth: { verify: key => ({ id: 'shared', name: 'Name', anonymous: false,
      scopes: key === 'no-scope' ? [] : ['work'], tenant: key === 'other' ? 'B' : 'A' }) },
    a2a: { scopes: ['work'], onMessage() {
      ++count;
      return { ...task(), metadata: { tenant: 'ignored', owner: 'ignored' } };
    } },
  });
  const headers = { authorization: 'Bearer fixture' };
  assert.equal((await rpc(g, 'message/send', follow, headers)).error.code, -32001);
  await rpc(g, 'message/send', { message }, headers);
  const saved = await rpc(g, 'tasks/get', { id: 'work' }, headers);
  assert.deepEqual(saved.result.metadata, { owner: 'shared', tenant: 'A' });
  for (const key of ['other', 'no-scope']) {
    const h = { authorization: 'Bearer ' + key };
    for (const method of ['tasks/get', 'tasks/cancel']) {
      assert.equal((await rpc(g, method, { id: 'work' }, h)).error.code, -32001);
    }
    assert.equal((await rpc(g, 'message/send', follow, h)).error.code, key === 'other' ? -32001 : -32600);
  }
  assert.equal(count, 1);
});

function artifact(artifactId: string, text: string, append = false) {
  return { kind: 'artifact-update', taskId: 'work', append, artifact: {
    artifactId, parts: [{ kind: 'text', text }],
  } };
}

test('concurrent replicas preserve all artifacts and merge append chunks by artifact id', async () => {
  class Interleaved extends MemoryStore {
    retries = 0;
    async compareAndSet<T>(key: string, prior: T, next: T, ttl?: number) {
      await new Promise<void>(r => setImmediate(r));
      const ok = await super.compareAndSet(key, prior, next, ttl);
      if (!ok) ++this.retries;
      return ok;
    }
  }
  const state = new Interleaved();
  const store = createStateTaskStore(state);
  await store.set(task());
  const worker = (name: string) => gateway({
    store: createStateTaskStore(state),
    async *onMessage() {
      for (let i = 0; i < 40; ++i) yield artifact(name + i, 'item');
    },
  });
  await Promise.all(['a', 'b'].map(async name => (await post(worker(name), 'message/stream', follow)).text()));
  assert.ok(state.retries > 0);
  const merge = gateway({
    store,
    async *onMessage() {
      yield artifact('a0', 'Hel');
      yield artifact('a0', 'lo', true);
      yield artifact('a0', ' world', true);
    },
  });
  await (await post(merge, 'message/stream', follow)).text();
  const { artifacts } = (await rpc(merge, 'tasks/get', { id: 'work' })).result;
  assert.equal(artifacts.length, 80);
  assert.equal(new Set(artifacts.map((a: any) => a.artifactId)).size, 80);
  const first = artifacts.find((a: any) => a.artifactId === 'a0');
  assert.deepEqual(first.parts.map((p: any) => p.text), ['Hel', 'lo', ' world']);
  state.dispose();
});

test('state-backed A2A snapshots require atomic add and compare-and-set', () => {
  const state = new MemoryStore();
  for (const name of ['add', 'compareAndSet']) {
    const incomplete = Object.create(state);
    incomplete[name] = undefined;
    assert.throws(() => createStateTaskStore(incomplete), /atomic add and compareAndSet/);
  }
  state.dispose();
});

test('1.0 files, media types and per-part metadata round trip through nullable fields', () => {
  const parts = [
    { text: '', metadata: { idx: 0 } },
    { data: { n: 1 }, metadata: { idx: 1 } },
    { raw: 'c2FtcGxl', filename: 'note.txt', mediaType: 'text/plain', metadata: { idx: 2 } },
    { url: 'https://files.example/one', filename: 'one.txt', mediaType: 'text/plain', metadata: {} },
  ];
  const legacy = messageFromV1({ role: 'ROLE_USER', parts: parts.map(p => ({
    text: null, data: null, url: null, raw: null, ...p,
  })) });
  assert.ok(legacy && typeof legacy === 'object' && 'parts' in legacy && Array.isArray(legacy.parts));
  assert.deepEqual(legacy.parts[2], {
    kind: 'file', file: { bytes: 'c2FtcGxl', name: 'note.txt', mimeType: 'text/plain' }, metadata: { idx: 2 },
  });
  Object.assign(legacy.parts[2].file, { uri: null });
  assert.deepEqual(messageToV1(legacy), { messageId: undefined, role: 'ROLE_USER', parts });
});

test('1.0 conversion keeps extension values and omits empty repeated fields without mutating the input', () => {
  const custom = { kind: 'vendor', payload: { items: [1, 2] } };
  const message = {
    messageId: 'example',
    role: 'ROLE_EXTENSION',
    parts: [custom],
    extensions: ['urn:example:extension'],
  };
  const input = { ...message, referenceTaskIds: [] };
  const converted = messageFromV1(input);
  assert.deepEqual(converted, message);
  assert.deepEqual(messageToV1(converted), message);
  assert.deepEqual(input.referenceTaskIds, []);
});

test('history projection covers sends, streams and reads without changing stored history', async () => {
  const history = [1, 2].map(index => ({ ...message, messageId: String(index) }));
  const g = gateway({ onMessage: () => ({ ...task(), metadata: null, history, artifacts: null }) });
  for (const limit of [0, 1]) {
    const params = { message, configuration: { historyLength: limit } };
    const sent = (await rpc(g, 'message/send', params)).result;
    assert.deepEqual(sent.history ?? [], limit ? [history[1]] : []);
    const reader = (await post(g, 'SendStreamingMessage', params, { 'a2a-version': '1.1' })).body!.getReader();
    const modern = (await event(reader)).task;
    assert.equal(modern.status.state, 'TASK_STATE_WORKING');
    assert.equal(modern.history?.length ?? 0, limit);
    assert.equal((await reader.read()).done, true);
    assert.deepEqual((await rpc(g, 'tasks/get', { id: 'work' })).result.history, history);
  }
});

test('unsupported A2A majors and imprecise numeric ids fail before dispatch', async () => {
  let calls = 0;
  const g = gateway({ onMessage() { ++calls; return task(); } });
  for (const unsupported of ['2.0', '99', 'bad']) {
    assert.equal((await rpc(g, 'SendMessage', { message }, { 'a2a-version': unsupported })).error.code, -32009);
  }
  const response = await g.handle(new Request(site.url + '/a2a', {
    method: 'POST', body: '{"jsonrpc":"2.0","method":"message/send","id":9007199254740993,"params":{"message":{"parts":[]}}}',
  }));
  const refused = await response.json();
  assert.equal(refused.id, null);
  assert.equal(refused.error.code, -32600);
  assert.equal(calls, 0);
});

test('1.0 advertises wrapped security schemes, legacy keeps OpenAPI shapes', async () => {
  const g = createAgentGateway({ site, auth: { keys: [{ key: 'fixture' }] } });
  const url = site.url + '/.well-known/agent-card.json';
  const card = await (await g.handle(new Request(url, { headers: { 'a2a-version': version } }))).json();
  assert.deepEqual(card.securitySchemes, {
    apiKey: { apiKeySecurityScheme: { name: 'X-API-Key', location: 'header' } },
    bearer: { httpAuthSecurityScheme: { scheme: 'bearer' } },
  });
  assert.deepEqual(card.securityRequirements,
    [{ schemes: { apiKey: { list: [] } } }, { schemes: { bearer: { list: [] } } }]);
  const legacy = await (await g.handle(new Request(url))).json();
  assert.deepEqual(legacy.security, [{ apiKey: [] }, { bearer: [] }]);
});
