import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const gateway = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  mcp: {
    tools: [{
      name: 'lookup_product', description: 'Find a product.', public: true, inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      handler: async (args: { name: string }) => ({ content: [{ type: 'text', text: `found: ${args.name}` }] }),
    }],
  },
});

test('GET /webmcp.js serves a browser script', async () => {
  const res = await gateway().handle(new Request('http://localhost/webmcp.js'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /javascript/);
  const script = await res.text();
  assert.match(script, /modelContext/);
  assert.match(script, /registerTool/);
});

test('the generated script registers tools that call back into /mcp', async () => {
  const script = await (await gateway().handle(new Request('http://localhost/webmcp.js'))).text();
  const registered: any[] = [];
  const calls: any[] = [];
  const fakeDocument = { modelContext: { registerTool: (tool: any) => { registered.push(tool); return Promise.resolve(); } } };
  const fakeFetch = async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers.Accept, 'application/json, text/event-stream');
    return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { content: [{ type: 'text', text: 'found: salt' }] } });
  };
  new Function('document', 'fetch', script)(fakeDocument, fakeFetch);

  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'lookup_product');
  const result = await registered[0].execute({ name: 'salt' });
  assert.equal(calls[0].url, '/mcp');
  assert.equal(calls[0].body.method, 'tools/call');
  assert.equal(calls[0].body.params.name, 'lookup_product');
  assert.equal(calls[0].body.params.arguments.name, 'salt');
  assert.equal(result.content[0].text, 'found: salt');
});
