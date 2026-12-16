import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { readWebMcpResponse as read } from '../src/webmcp-response.ts';

const id = 'call-1';
const result = { jsonrpc: '2.0', id, result: { text: 'pain au levain 🍞' } };
const text = JSON.stringify(result);
const streamType = { 'content-type': 'Text/Event-Stream; charset=UTF-8' };
const sse = (body: string) => new Response(body, { headers: streamType });

test('WebMCP consumes real AgentGate JSON and progress SSE without calling a tool twice', async () => {
  let calls = 0;
  const gw = createAgentGateway({
    site: { name: 'Bakery', url: 'https://bakery.example' },
    mcp: { tools: [{
      name: 'menu', description: 'List breads.', public: true, inputSchema: { type: 'object' },
      handler: async (_, ctx) => {
        calls += 1;
        ctx.progress?.(1, 2, 'reading menu');
        return { content: [{ type: 'text', text: 'bread' }] };
      },
    }] },
  });
  for (const progressToken of [undefined, 'progress-1']) {
    const response = await gw.handle(new Request('https://bakery.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
        name: 'menu', arguments: {}, _meta: { progressToken },
      } }),
    }));
    assert.equal(response.headers.get('content-type')?.split(';')[0], progressToken ? 'text/event-stream' : 'application/json');
    assert.equal((await read(response, id)).result.content[0].text, 'bread');
    assert.equal(response.body?.locked, false);
  }
  assert.equal(calls, 2);
});

test('embedded reader handles fragmented UTF-8, CRLF, CR and LF, priming and multi-line events', async () => {
  const embedded: typeof read = new Function('return (' + read.toString() + ')')();
  const frames = [
    '\uFEFF: keepalive\r\nid: 123\r\nretry: 3000\r\ndata:\r\n\r\n',
    'event: ping\ndata: keepalive\n\n',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":0}}\r\r',
    'data: {"jsonrpc":"2.0","id":"other","result":{}}\r\n\r\n',
    'data: {"jsonrpc":"2.0","id":"call-1","method":"ping"}\n\n',
    'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata:"id":"call-1",\ndata: "result":{"text":"pain au levain 🍞"}}\r\r',
  ].join('');
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(frames)) controller.enqueue(Uint8Array.of(byte));
      // Leave the stream open. A terminal reply should be returned immediately.
    },
    cancel() { cancelled = true; },
  });
  assert.deepEqual(await embedded(new Response(stream, { headers: streamType }), id), result);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test('WebMCP passes through JSON-RPC errors and stops at the matching message', async () => {
  const error = { jsonrpc: '2.0', id, error: { code: -32602, message: 'Bad input' } };
  const noId = { ...error, id: null };
  assert.deepEqual(await read(Response.json(noId, { status: 400 }), id), noId);
  assert.deepEqual(await read(sse('data:' + JSON.stringify(error) + '\n\ndata: bad\n\n'), id), error);
  assert.deepEqual(await read(sse('data: ' + text + '\n\ndata: bad\n\n'), id), result);
  assert.deepEqual(await read(new Response(text, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } }), id), result);
});

test('WebMCP rejects malformed, truncated, uncorrelated or unexpected responses', async () => {
  await assert.rejects(read(Response.json(result), 'another'), /Mismatched/);
  await assert.rejects(read(sse('data: ' + text + '\n\n'), 'another'), /ended/);
  await assert.rejects(read(sse('data: ' + text + '\n'), id), /ended/);
  await assert.rejects(read(sse('data: malformed\n\n'), id), /Invalid MCP/);
  await assert.rejects(read(Response.json({ ...result, error: {} }), id), /Invalid MCP/);
  await assert.rejects(read(Response.json({ id, result: {} }), id), /Invalid MCP/);
  await assert.rejects(read(new Response(null), id), /Empty/);
  await assert.rejects(read(new Response(text), id), /Unsupported/);
});

test('WebMCP aborts blocked reads and releases streams even if their cancel hooks fail', async () => {
  for (const preAborted of [false, true]) {
    const controller = new AbortController();
    let cancelled = false;
    const response = new Response(new ReadableStream({
      cancel() {
        cancelled = true;
        throw new Error('gone');
      },
    }), { headers: streamType });
    if (preAborted) controller.abort();
    const pending = read(response, id, controller.signal);
    if (!preAborted) controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cancelled, true);
    assert.equal(response.body?.locked, false);
  }
});

test('WebMCP bounds the response even without a length header or complete SSE line', async () => {
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  for (const type of ['application/json', 'text/event-stream']) {
    let cancelled = false;
    let left = 18;
    const response = new Response(new ReadableStream({
      pull(controller) {
        if (left-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': type } });
    await assert.rejects(read(response, id), /exceeds 16 MiB/);
    assert.equal(response.body?.locked, false);
    assert.equal(cancelled, true);
  }
});
