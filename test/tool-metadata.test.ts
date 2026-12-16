import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/index.ts';

const site = { name: 'Annotation Co', url: 'https://annotations.example' };
const ok = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

function makeGateway() {
  return createAgentGateway({
    site,
    auth: { keys: [{ key: 'customer-key', scopes: ['quotes:read'] }] },
    mcp: {
      tools: [
        {
          name: 'search',
          title: 'Catalog search',
          description: 'public search',
          inputSchema: { type: 'object' },
          public: true,
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: ok,
        },
        {
          name: 'my_quotes',
          description: 'private quotes',
          inputSchema: { type: 'object' },
          scopes: ['quotes:read'],
          annotations: { readOnlyHint: true },
          handler: ok,
        },
      ],
    },
  });
}

async function rpc(gw: ReturnType<typeof makeGateway>, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await gw.handle(
    new Request('https://annotations.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return JSON.parse(line!.slice(5).trim());
  }
  return JSON.parse(text);
}

test('tools/list preserves title and annotation hints, including explicit false', async () => {
  const gw = makeGateway();
  const body = await rpc(gw, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { authorization: 'Bearer customer-key' });
  const search = body.result.tools.find((t: any) => t.name === 'search');
  assert.equal(search.title, 'Catalog search');
  assert.deepEqual(search.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  // Explicit false must survive serialization: a dropped key would read as unset.
  assert.equal(Object.hasOwn(search.annotations, 'destructiveHint'), true);
  assert.equal(Object.hasOwn(search.annotations, 'openWorldHint'), true);
});

test('the per-caller MCP card carries the same tool metadata', async () => {
  const gw = makeGateway();
  const res = await gw.handle(new Request('https://annotations.example/.well-known/mcp-server-card.json'));
  const card = await res.json() as any;
  const search = card.tools.find((t: any) => t.name === 'search');
  assert.equal(search.title, 'Catalog search');
  assert.deepEqual(search.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
});

test('annotation hints never change access policy', async () => {
  const gw = makeGateway();
  // readOnlyHint on my_quotes does not make it public.
  const anon = await rpc(gw, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.deepEqual(anon.result.tools.map((t: any) => t.name), ['search']);
  const call = await rpc(gw, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'my_quotes', arguments: {} } });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /Forbidden/);
});

test('webmcp.js passes only fields WebMCP supports', async () => {
  const gw = makeGateway();
  const res = await gw.handle(new Request('https://annotations.example/webmcp.js'));
  const script = await res.text();
  assert.match(script, /search/);
  assert.doesNotMatch(script, /idempotentHint|destructiveHint|openWorldHint|my_quotes/);
  const tools: any[] = [];
  new Function('document', script)({ modelContext: { registerTool: (tool: unknown) => tools.push(tool) } });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].title, 'Catalog search');
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true });
});
