import test from 'node:test';
import assert from 'node:assert/strict';
import { importOpenApiTools, type OpenApiDocument } from '../src/importers/openapi.ts';
import { createAgentGateway } from '../src/gateway.ts';
import type { ToolContext } from '../src/types.ts';

const ctx = (headers: Record<string, string> = {}): ToolContext => ({
  principal: { id: 'key:abc', name: 'ben', scopes: [], anonymous: false },
  request: new Request('http://localhost/mcp', { headers }),
  signal: new AbortController().signal,
});

const fakeFetch = () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response('ok', { status: 200 });
  };
  return { calls, fetch };
};

const doc: OpenApiDocument = {
  openapi: '3.0.3',
  info: { title: 'Orders', version: '1.0.0' },
  servers: [{ url: 'https://api.example' }],
  paths: {
    '/orders': {
      get: { operationId: 'listOrders', responses: { '200': { description: 'ok' } } },
      post: { operationId: 'createOrder', responses: { '200': { description: 'ok' } } },
    },
  },
};

test('upstreamAuth adds the host credential to upstream calls, never the agent token', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc,  fetch, upstreamAuth: { value: 'Bearer up-key' } });
  await tool.handler({}, ctx({ authorization: 'Bearer agent-token' }));
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer up-key');
  assert.ok(!JSON.stringify(calls[0].init.headers).includes('agent-token'));
});

test('an upstreamAuth value function is awaited on every call', async () => {
  const { calls, fetch } = fakeFetch();
  let n = 0;
  const [tool] = importOpenApiTools({ document: doc,  fetch, upstreamAuth: { value: async () => `Bearer fresh-${++n}` } });
  await tool.handler({}, ctx());
  await tool.handler({}, ctx());
  assert.deepEqual(calls.map((call) => (call.init.headers as Record<string, string>).authorization), ['Bearer fresh-1', 'Bearer fresh-2']);
});

test('upstreamAuth can target a custom header', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc,  fetch, upstreamAuth: { header: 'x-api-key', value: 'k-1' } });
  await tool.handler({}, ctx());
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers['x-api-key'], 'k-1');
  assert.equal(headers.authorization, undefined);
});

test('requireApproval marks only the matching operations', () => {
  const tools = importOpenApiTools({ document: doc,  requireApproval: ({ method }) => method === 'post' });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.createOrder.requiresApproval, true);
  assert.notEqual(byName.listOrders.requiresApproval, true);
});

test('a tool marked requiresApproval enters the approval flow without a gateway matcher', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Approvals Inc', url: 'https://test.example' },
    auth: { keys: [{ key: 'secret-key', name: 'ben', scopes: ['pay:write'] }] },
    approvals: {},
    mcp: {
      tools: [{
        name: 'charge_card',
        scopes: ['pay:write'],
        inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
        requiresApproval: true,
        handler: () => ({ content: [{ type: 'text', text: 'charged' }] }),
      }],
    },
  });
  const res = await gateway.handle(new Request('https://test.example/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'charge_card', arguments: { amount: 5 } } }),
  }));
  const text = await res.text();
  assert.match(text, /Approval required/);
  assert.doesNotMatch(text, /charged/);
});
