import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const gatewayWithEcho = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example', description: 'Commercial kitchen supplies.' },
  a2a: {
    skills: [{ id: 'catalog-lookup', name: 'Catalog lookup', description: 'Find a product in the catalog.' }],
    onMessage: (message) => ({
      kind: 'message',
      messageId: 'reply-1',
      role: 'agent',
      parts: [{ kind: 'text', text: `echo: ${message.parts.map((p) => p.text).join(' ')}` }],
    }),
  },
});

test('GET /.well-known/agent-card.json serves a valid Agent Card', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/.well-known/agent-card.json'));
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.name, 'Mentor Kitchen Supply');
  assert.equal(card.protocolVersion, '0.2.5');
  assert.equal(card.url, 'https://kitchen.example/a2a');
  assert.equal(card.skills[0].id, 'catalog-lookup');
});

test('POST /a2a message/send dispatches to the handler', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi there' }] } },
    }),
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    jsonrpc: '2.0', id: 7,
    result: { kind: 'message', messageId: 'reply-1', role: 'agent', parts: [{ kind: 'text', text: 'echo: hi there' }] },
  });
});

test('POST /a2a with a bad body returns a JSON-RPC error', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', { method: 'POST', body: 'not json' }));
  const body = await res.json();
  assert.equal(body.error.code, -32700);
});

test('POST /a2a with an unknown method returns -32601', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'nope' }),
  }));
  assert.equal((await res.json()).error.code, -32601);
});
