import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/index.ts';

const site = { name: 'Discovery Co', url: 'https://discovery.example' };
const ok = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

function makeGateway() {
  return createAgentGateway({
    site,
    auth: { keys: [{ key: 'customer-key', scopes: ['quotes:read'] }] },
    mcp: {
      resources: [
        { name: 'invoice', uri: 'orders://invoice', scopes: ['quotes:read'], read: () => ({ contents: [] }) },
      ],
      prompts: [
        { name: 'summarize', scopes: ['quotes:read'], get: () => ({ messages: [] }) },
      ],
      tools: [
        { name: 'search', description: 'public search', inputSchema: { type: 'object' }, public: true, handler: ok },
        { name: 'my_quotes', description: 'private quotes', inputSchema: { type: 'object' }, scopes: ['quotes:read'], handler: ok },
      ],
    },
  });
}

async function rpc(gw: ReturnType<typeof makeGateway>, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await gw.handle(
    new Request('https://discovery.example/mcp', {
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

const listTools = (gw: ReturnType<typeof makeGateway>, headers: Record<string, string> = {}) =>
  rpc(gw, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, headers);

test('tools/list as anonymous shows only public operations', async () => {
  const gw = makeGateway();
  const body = await listTools(gw);
  assert.deepEqual(body.result.tools.map((t: any) => t.name), ['search']);
});

test('tools/list with the right scope shows the protected operation', async () => {
  const gw = makeGateway();
  const body = await listTools(gw, { authorization: 'Bearer customer-key' });
  assert.deepEqual(body.result.tools.map((t: any) => t.name).sort(), ['my_quotes', 'search']);
});

test('the caller-specific card matches every list response for both anonymous and scoped callers', async () => {
  const gateway = makeGateway();
  for (const signedIn of [false, true]) {
    const headers: Record<string, string> = signedIn ? { authorization: 'Bearer customer-key' } : {};
    const card = await gateway.handle(new Request(site.url + '/.well-known/mcp-server-card.json', { headers }));
    const catalog = await card.json();
    for (const section of ['tools', 'resources', 'prompts']) {
      const response = await rpc(gateway, { jsonrpc: '2.0', id: 1, method: section + '/list' }, headers);
      assert.deepEqual(catalog[section], response.result[section]);
    }
    assert.deepEqual(catalog.resources, signedIn ? [{ name: 'invoice', uri: 'orders://invoice' }] : []);
    assert.deepEqual(catalog.prompts, signedIn ? [{ name: 'summarize' }] : []);
  }
});

test('webmcp.js registers only tools an anonymous browser could call', async () => {
  const gw = makeGateway();
  const res = await gw.handle(new Request('https://discovery.example/webmcp.js'));
  const script = await res.text();
  assert.match(script, /search/);
  assert.doesNotMatch(script, /my_quotes/);
});

test('the public MCP server card does not publish private tool details', async () => {
  const gw = makeGateway();
  const res = await gw.handle(new Request('https://discovery.example/.well-known/mcp-server-card.json'));
  const card = JSON.parse(await res.text());
  const names = JSON.stringify(card);
  assert.match(names, /search/);
  assert.doesNotMatch(names, /my_quotes/);
});

test('decideToolCall is the shared decision: scope missing is denied with the required scopes', () => {
  const gw = makeGateway();
  const tool = gw.registry.tools.get('my_quotes')!;
  const anonymous = { id: 'anon', name: 'anonymous', scopes: [], anonymous: true };
  const customer = { id: 'key:customer', name: 'customer', scopes: ['quotes:read'], anonymous: false };
  assert.deepEqual(gw.decideToolCall(anonymous, tool), { allowed: false, reason: 'missing_scopes', requiredScopes: ['quotes:read'] });
  assert.deepEqual(gw.decideToolCall(customer, tool), { allowed: true });
});
