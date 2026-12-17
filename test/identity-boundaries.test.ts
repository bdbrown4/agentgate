import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { A2ARequestError } from '../src/surfaces/a2a.ts';
import { MemoryStore } from '../src/state.ts';
import { webMcpScript } from '../src/surfaces/webmcp.ts';

const site = { name: 'Library', url: 'https://library.example' };
const message = { message: { role: 'user', parts: [{ kind: 'text', text: 'hours' }] } };
const verify = (key: string) => key === 'reader' ?
  { id: 'member:1', name: 'Member', scopes: ['read'], anonymous: false } : undefined;
function request(method: string, params: object = {}, key?: string) {
  return new Request(site.url + (method.startsWith('message/') ? '/a2a' : '/mcp'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

test('a required verifier is enforced for MCP and A2A even when no other identity provider is installed', async () => {
  let calls = 0;
  const gateway = createAgentGateway({ site, auth: { required: true, verify },
    a2a: { onMessage: () => { calls++; return { kind: 'message', role: 'agent', parts: [] }; } },
  });
  for (const method of ['tools/list', 'message/send']) {
    for (const key of [undefined, 'unrecognized']) {
      const response = await gateway.handle(request(method, message, key));
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate')!, /Bearer/);
    }
    assert.equal(calls, 0);
    assert.equal((await gateway.handle(request(method, message, 'reader'))).status, 200);
  }
  assert.equal(calls, 1);
});

test('Fetch requests without an address keep verified, failed and anonymous quotas separate', async () => {
  const store = new MemoryStore();
  const gw = createAgentGateway({ site, auth: { verify }, rateLimit: { max: 1, store } });
  const send = async (key?: string) => (await gw.handle(request('tools/list', {}, key))).status;
  assert.equal(await send(), 200);
  assert.equal(await send(), 429);
  assert.equal(await send('unrecognized'), 401);
  assert.equal(await send('unknown'), 429);
  assert.equal(await send('reader'), 200);
  assert.equal(await send('reader'), 429);
  assert.equal((await store.list('rate:ip:unknown')).length, 0);
});

test('resources and prompts are filtered consistently on the card, list and invocation', async () => {
  let calls = 0;
  const resource = { name: 'book', uri: 'library://book', scopes: ['read'], read() { calls++; return { contents: [] }; } };
  const prompt = { name: 'summary', scopes: ['read'], get() { calls++; return { messages: [] }; } };
  const gw = createAgentGateway({ site, auth: { verify }, mcp: { resources: [resource], prompts: [prompt] } });
  const card = async (key?: string) => (await gw.handle(new Request(site.url + '/.well-known/mcp-server-card.json',
    { headers: key ? { 'x-api-key': key } : {} }))).json();
  for (const key of [undefined, 'reader']) {
    const description = await card(key);
    for (const [kind, action, params] of [['resources', 'read', { uri: resource.uri }], ['prompts', 'get', { name: prompt.name }]] as const) {
      const list = await (await gw.handle(request(kind + '/list', {}, key))).json();
      assert.deepEqual(list.result[kind], description[kind]);
      assert.equal(description[kind].length, key ? 1 : 0);
      const response = await (await gw.handle(request(kind + '/' + action, params, key))).json();
      if (key) assert.ok(response.result);
      else assert.equal(response.error.code, -32602);
    }
    assert.equal(calls, key ? 2 : 0);
  }
  resource.scopes.length = 0;
  assert.deepEqual((await card()).resources, []);
  assert.throws(() => gw.registry.prompts.register({ ...prompt, name: 'invalid', scopes: [] }), /scope/);
});

test('out-of-scope tools are hidden before validation', async () => {
  let validations = 0;
  const gw = createAgentGateway({ site, auth: { verify }, validator: () => { validations++; return null; },
    mcp: { tools: [{ name: 'book', scopes: ['read'], description: 'Read', inputSchema: { type: 'object' },
      handler: () => ({ content: [] }) }] } });
  const call = async (key?: string) => (await gw.handle(request('tools/call', { name: 'book' }, key))).json();
  assert.deepEqual((await call()).error, { code: -32602, message: 'Unknown tool: book' });
  assert.equal(validations, 0);
  assert.ok((await call('reader')).result);
  assert.equal(validations, 1);
});

test('streaming A2A errors respect the public error policy', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  for (const exposeErrors of [false, true]) {
    for (const typed of [false, true]) {
      const gw = createAgentGateway({ site, exposeErrors,
        a2a: { onMessage: async function* () {
          if (typed) throw new A2ARequestError(-32602, 'Check quantity');
          throw new Error('Private diagnostic');
        } },
      });
      const response = await gw.handle(request('message/stream', message));
      const event = JSON.parse((await response.text()).trim().slice('data: '.length));
      assert.deepEqual(event.error, typed ? { code: -32602, message: 'Check quantity' }
        : { code: -32603, message: exposeErrors ? 'Private diagnostic' : 'Internal error' });
    }
  }
  assert.equal(errors.mock.callCount(), 2);
});

test('catalog tool copy stays inline text in guides and serialized data in WebMCP', async () => {
  const gw = createAgentGateway({ site, guides: { llmsTxt: true, agentsMarkdown: true },
    mcp: { tools: [{ name: 'book', public: true, title: 'Book\n## New line',
      description: '[sample](https://example.com) <b>text</b> </script>', inputSchema: { type: 'object' },
      handler: () => ({ content: [] }) }] } });
  for (const path of ['/llms.txt', '/agents.md']) {
    const text = await (await gw.handle(new Request(site.url + path))).text();
    assert.doesNotMatch(text, /^## New line|\[sample\]\(|<b>/m);
    assert.ok(text.includes('Book') && text.includes('New line'));
  }
  const source = webMcpScript(gw);
  assert.ok(!source.includes('</script>'));
  assert.ok(source.includes('\\u003c/script>'));
});
