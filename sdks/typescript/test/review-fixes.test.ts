import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const site = { name: 'Test Co', url: 'https://test.example', description: 'A test site.' };
const keys = [
  { key: 'key-a', name: 'alice', scopes: ['*'] },
  { key: 'key-b', name: 'bob', scopes: ['*'] },
];

function makeGateway(extra: Record<string, unknown> = {}) {
  return createAgentGateway({ site, auth: { keys }, ...extra });
}

const post = (gw: ReturnType<typeof makeGateway>, path: string, body: unknown, headers: Record<string, string> = {}) =>
  gw.handle(new Request('https://test.example' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  }));

const get = (gw: ReturnType<typeof makeGateway>, path: string, headers: Record<string, string> = {}) =>
  gw.handle(new Request('https://test.example' + path, { headers: { accept: 'text/event-stream', ...headers } }));

test('an MCP session belongs to the principal that initialized it', async () => {
  const gw = makeGateway();
  const init = await post(gw, '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { authorization: 'Bearer key-a' });
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id')!;
  assert.ok(session);

  // The owner can use it.
  const own = await post(gw, '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { authorization: 'Bearer key-a', 'mcp-session-id': session });
  assert.equal(own.status, 200);

  // Another caller gets the same answer as an unknown session - no oracle.
  const other = await post(gw, '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { authorization: 'Bearer key-b', 'mcp-session-id': session });
  assert.equal(other.status, 404);
  const deleteOther = await gw.handle(new Request('https://test.example/mcp', { method: 'DELETE', headers: { authorization: 'Bearer key-b', 'mcp-session-id': session } }));
  assert.equal(deleteOther.status, 404);
  const streamOther = await get(gw, '/mcp', { authorization: 'Bearer key-b', 'mcp-session-id': session });
  assert.equal(streamOther.status, 404);

  // A client-supplied session id on initialize is ignored (a fresh one comes back).
  const reinit = await post(gw, '/mcp', { jsonrpc: '2.0', id: 4, method: 'initialize', params: {} }, { authorization: 'Bearer key-b', 'mcp-session-id': session });
  assert.notEqual(reinit.headers.get('mcp-session-id'), session);
});

test('A2A tasks belong to the caller that created them', async () => {
  const gw = makeGateway({
    a2a: {
      onMessage: async () => ({
        kind: 'task',
        id: 'task-1',
        status: { state: 'completed', timestamp: new Date().toISOString() },
      }),
    },
  });
  const sent = await post(gw, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } }, { authorization: 'Bearer key-a' });
  assert.equal(sent.status, 200);

  const mine = await post(gw, '/a2a', { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task-1' } }, { authorization: 'Bearer key-a' });
  assert.ok((await mine.json()).result);

  const theirs = await post(gw, '/a2a', { jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: 'task-1' } }, { authorization: 'Bearer key-b' });
  assert.equal((await theirs.json()).error.code, -32001);
  const cancel = await post(gw, '/a2a', { jsonrpc: '2.0', id: 4, method: 'tasks/cancel', params: { id: 'task-1' } }, { authorization: 'Bearer key-b' });
  assert.equal((await cancel.json()).error.code, -32001);
});

test('A2A scopes can gate message/send', async () => {
  const gw = createAgentGateway({
    site,
    auth: { keys: [{ key: 'key-a', name: 'alice', scopes: [] }] },
    a2a: {
      scopes: ['a2a:send'],
      onMessage: async () => ({ kind: 'message', messageId: 'r', role: 'agent', parts: [{ kind: 'text', text: 'ok' }] }),
    },
  });
  const res = await post(gw, '/a2a', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } }, { authorization: 'Bearer key-a' });
  assert.match(JSON.stringify(await res.json()), /Insufficient scope/);
});

test('a throwing resource returns a generic error unless exposeErrors', async () => {
  const build = (exposeErrors: boolean) => createAgentGateway({
    site,
    exposeErrors,
    mcp: {
      resources: [{
        uri: 'db://secret',
        name: 'secret',
        read: () => { throw new Error('connect failed: postgres://admin:hunter2@10.0.0.5/prod'); },
      }],
    },
  });
  const body = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'db://secret' } };

  const quiet = await (await post(build(false), '/mcp', body)).json();
  assert.equal(quiet.error.code, -32603);
  assert.equal(quiet.error.message, 'Internal error');
  assert.doesNotMatch(JSON.stringify(quiet), /hunter2|10\.0\.0\.5/);

  const loud = await (await post(build(true), '/mcp', body)).json();
  assert.match(loud.error.message, /postgres:/);
});
