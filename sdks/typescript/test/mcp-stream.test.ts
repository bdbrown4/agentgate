import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

function makeGateway(onCall?: () => void) {
  return createAgentGateway({
    site: { name: 'Stream Co', url: 'https://stream.example' },
    mcp: {
      tools: [{
        name: 'slow',
        description: 'Reports progress while working.',
        public: true,
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args: unknown, ctx: { progress?: (progress: number, total?: number, message?: string) => void }) => {
          onCall?.();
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

test('SSE-only clients get one framed result without a progressToken', async () => {
  const gw = makeGateway();
  const session = await init(gw);
  const res = await post(
    gw,
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'slow', arguments: {} } },
    { accept: 'text/event-stream', 'mcp-session-id': session },
  );
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const message = { jsonrpc: '2.0', id: 10, result: { content: [{ type: 'text', text: 'done' }] } };
  assert.equal(await res.text(), `event: message\ndata: ${JSON.stringify(message)}\n\n`);
});

test('SSE preserves initialize session headers and bodyless acknowledgements', async () => {
  const gw = makeGateway();
  for (const _meta of [{}, { progressToken: 'init' }]) {
    const res = await post(gw, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { _meta } }, { accept: 'text/event-stream' });
    const session = res.headers.get('mcp-session-id')!;
    assert.match(session, /^[0-9a-f-]{36}$/);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.match(await res.text(), /"protocolVersion"/);
    const ack = await post(gw, { jsonrpc: '2.0', method: 'notifications/initialized', params: { _meta } }, {
      accept: 'text/event-stream', 'mcp-session-id': session,
    });
    assert.equal(ack.status, 202);
    assert.equal(ack.body, null);
  }
});

test('MCP parse errors retain the JSON-RPC error and signal HTTP 400', async () => {
  const gw = makeGateway();
  for (const version of ['2025-11-25', '2026-07-28']) {
    const res = await gw.handle(new Request('https://stream.example/mcp', {
      method: 'POST', body: '{bad json',
      headers: { 'content-type': 'application/json', 'mcp-protocol-version': version, accept: 'application/json, text/event-stream' },
    }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
});

test('MCP honors weights, exclusions, wildcard fallback and exact media names', async () => {
  const gw = makeGateway();
  const call = { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'slow', _meta: { progressToken: 0 } } };
  for (const accept of [
    '*/*', 'application/json', 'application/json, text/event-stream;q=0', 'text/event-stream;q=0, */*',
    'application/json, text/event-stream;q=.9', 'application/json; note="a,b; text/event-stream"',
  ]) {
    const res = await post(gw, call, { accept });
    assert.match(res.headers.get('content-type')!, /application\/json/, accept);
    assert.equal((await res.json()).id, 14);
  }
  for (const accept of ['application/json, TEXT/EVENT-STREAM', 'application/*;q=.2, text/*', 'application/json;q=0, */*']) {
    const res = await post(gw, call, { accept });
    assert.equal(res.headers.get('content-type'), 'text/event-stream', accept);
    assert.match(await res.text(), /"progressToken":0/);
  }
  const session = await init(gw);
  const excluded = await gw.handle(new Request('https://stream.example/mcp', {
    headers: { accept: 'text/event-stream;q=0, */*', 'mcp-session-id': session },
  }));
  assert.equal(excluded.status, 400);
});

test('an unacceptable response format is rejected before a tool can run', async () => {
  let calls = 0;
  const gw = makeGateway(() => calls++);
  const call = { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'slow' } };
  for (const accept of ['text/event-stream-plus', 'text/event-stream;q=0, application/*;q=0, */*', 'image/png']) {
    const res = await post(gw, call, { accept });
    assert.equal(res.status, 406, accept);
    assert.equal((await res.json()).id, 15);
  }
  assert.equal(calls, 0);
});

test('SSE preserves legacy batch rules and emits one event per reply', async () => {
  const gw = makeGateway();
  const batch = [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }];
  const legacy = await post(gw, batch, { accept: 'text/event-stream', 'mcp-protocol-version': '2025-03-26' });
  assert.equal(await legacy.text(), [1, 2].map(id => `event: message\ndata: {"jsonrpc":"2.0","id":${id},"result":{}}\n\n`).join(''));
  const refused = await post(gw, batch, { accept: 'text/event-stream', 'mcp-protocol-version': '2025-11-25' });
  assert.equal(refused.headers.get('content-type'), 'text/event-stream');
  assert.match(await refused.text(), /"code":-32600/);
});
