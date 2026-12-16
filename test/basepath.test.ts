import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const makeGateway = () => createAgentGateway({
  site: { name: 'Prefixed Co', url: 'https://prefixed.example' },
  basePath: '/api',
  auth: { oauth: {} },
  mcp: {
    tools: [{
      name: 'echo',
      description: 'Echo.',
      public: true,
      inputSchema: { type: 'object', properties: {} },
      handler: () => ({ content: [{ type: 'text', text: 'hi' }] }),
    }],
  },
  a2a: {
    onMessage: () => ({ kind: 'message', messageId: 'm', role: 'agent', parts: [] }),
  },
});

const get = (gw: ReturnType<typeof makeGateway>, path: string) =>
  gw.handle(new Request('https://prefixed.example' + path));

test('basePath prefixes every surface', async () => {
  const gw = makeGateway();
  for (const path of [
    '/api/health',
    '/api/llms.txt',
    '/api/.well-known/ai-catalog.json',
    '/api/.well-known/agent-card.json',
    '/api/.well-known/oauth-authorization-server',
    '/api/.well-known/oauth-protected-resource',
    '/api/webmcp.js',
  ]) {
    assert.equal((await get(gw, path)).status, 200, path);
  }
  assert.equal((await get(gw, '/llms.txt')).status, 404);

  const mcp = await gw.handle(new Request('https://prefixed.example/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }));
  assert.equal(mcp.status, 200);

  const a2a = await gw.handle(new Request('https://prefixed.example/api/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [] } } }),
  }));
  assert.equal(a2a.status, 200);
});

test('advertised URLs match the prefixed routes', async () => {
  const gw = makeGateway();
  const card = await (await get(gw, '/api/.well-known/agent-card.json')).json();
  assert.equal(card.url, 'https://prefixed.example/api/a2a');

  const catalog = await (await get(gw, '/api/.well-known/ai-catalog.json')).json();
  assert.ok(JSON.stringify(catalog).includes('https://prefixed.example/api/'), 'catalog URLs carry the prefix');

  const llms = await (await get(gw, '/api/llms.txt')).text();
  assert.match(llms, /https:\/\/prefixed\.example\/api\//);

  const metadata = await (await get(gw, '/api/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, 'https://prefixed.example/api');
  assert.equal(metadata.token_endpoint, 'https://prefixed.example/api/oauth/token');
});
