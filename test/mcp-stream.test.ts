import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

function makeGateway() {
  return createAgentGateway({
    site: { name: 'Stream Co', url: 'https://stream.example' },
    mcp: {
      tools: [{
        name: 'slow',
        description: 'Reports progress while working.',
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args: unknown, ctx: { progress?: (progress: number, total?: number, message?: string) => void }) => {
          ctx.progress?.(1, 2, 'halfway');
          ctx.progress?.(2, 2);
          return { content: [{ type: 'text', text: 'done' }] };
        },
      }],
    },
  });
}

const post = (gw: ReturnType<typeof makeGateway>, body: unknown, headers: Record<string, string> = {}) =>
  gw.handle(new Request('https://stream.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));

async function init(gw: ReturnType<typeof makeGateway>): Promise<string> {
  const res = await post(gw, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  return res.headers.get('mcp-session-id')!;
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  while (!buffer.includes('\n\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  return buffer;
}

test('initialize opens a session and returns its id', async () => {
  const gw = makeGateway();
  const res = await post(gw, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(res.headers.get('mcp-session-id')!, /^[0-9a-f-]{36}$/);
});

test('GET /mcp is an SSE stream scoped to a session', async () => {
  const gw = makeGateway();
  const session = await init(gw);

  const noSession = await gw.handle(new Request('https://stream.example/mcp'));
  assert.equal(noSession.status, 400);

  const unknown = await gw.handle(new Request('https://stream.example/mcp', { headers: { 'mcp-session-id': 'nope', accept: 'text/event-stream' } }));
  assert.equal(unknown.status, 404);

  const res = await gw.handle(new Request('https://stream.example/mcp', { headers: { 'mcp-session-id': session, accept: 'text/event-stream' } }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);

  const reader = res.body!.getReader();
  assert.match(await readEvent(reader), /: connected/);

  const pending = readEvent(reader);
  gw.mcpRuntime!.broadcast({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  assert.match(await pending, /notifications\/tools\/list_changed/);
  await reader.cancel();
});

test('a session id that was never issued is a 404', async () => {
  const gw = makeGateway();
  const res = await post(gw, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': 'made-up' });
  assert.equal(res.status, 404);
});

test('DELETE /mcp is refused for an anonymous session and the session survives', async () => {
  const gw = makeGateway();
  const session = await init(gw);
  const del = await gw.handle(new Request('https://stream.example/mcp', { method: 'DELETE', headers: { 'mcp-session-id': session } }));
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('allow'), 'GET, POST');
  const after = await gw.handle(new Request('https://stream.example/mcp', { headers: { 'mcp-session-id': session, accept: 'text/event-stream' } }));
  assert.equal(after.status, 200);
  await after.body!.cancel();
});

test('a POST that accepts text/event-stream streams progress then the result', async () => {
  const gw = makeGateway();
  const session = await init(gw);
  const res = await post(
    gw,
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow', arguments: {}, _meta: { progressToken: 'tok-1' } } },
    { accept: 'text/event-stream', 'mcp-session-id': session },
  );
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /"method":"notifications\/progress"/);
  assert.match(text, /"progressToken":"tok-1"/);
  assert.match(text, /"progress":1/);
  assert.match(text, /"text":"done"/);
});

test('no progress notifications without a progressToken', async () => {
  const gw = makeGateway();
  const session = await init(gw);
  const res = await post(
    gw,
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'slow', arguments: {} } },
    { accept: 'text/event-stream', 'mcp-session-id': session },
  );
  assert.match(res.headers.get('content-type')!, /application\/json/);
  const text = await res.text();
  assert.doesNotMatch(text, /notifications\/progress/);
  assert.match(text, /"text":"done"/);
});

test('initialize that accepts SSE still returns the session header', async () => {
  const gw = makeGateway();
  const res = await post(gw, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { accept: 'text/event-stream' });
  assert.match(res.headers.get('mcp-session-id')!, /^[0-9a-f-]{36}$/);
  assert.match(res.headers.get('content-type')!, /application\/json/);
});
