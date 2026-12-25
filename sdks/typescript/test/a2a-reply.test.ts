import assert from 'node:assert/strict';
import test from 'node:test';
import { a2aReplyModes, a2aReplyParts } from '../src/a2a-reply.ts';
import { createAgentGateway } from '../src/gateway.ts';
import type { A2AMessage } from '../src/surfaces/a2a.ts';

const result = { pickup: { day: 'Friday', items: ['loaf'] } };
const text = { kind: 'text', text: JSON.stringify(result) };
const data = { kind: 'data', data: result };

test('A2A defaults to JSON text first and structured data, once each', () => {
  for (const modes of [undefined, [], ['*/*'], ['application/json', 'text/plain', 'text/*']]) {
    assert.deepEqual(a2aReplyModes(modes), { text: true, data: true, supported: true });
    const parts: A2AMessage['parts'] = a2aReplyParts(result, modes);
    assert.deepEqual(parts, [text, data]);
  }
});

test('A2A single-mode requests handle case, parameters, wildcards and duplicates', () => {
  for (const modes of [[' TEXT/Plain ; charset=UTF-8 '], ['text/*', 'text/plain'], ['text/plain', 'audio/mpeg']]) {
    assert.deepEqual(a2aReplyModes(modes), { text: true, data: false, supported: true });
    assert.deepEqual(a2aReplyParts(result, modes), [text]);
  }
  for (const modes of [[' Application/JSON; charset=UTF-8 '], ['application/*'], ['image/png', 'application/json']]) {
    assert.deepEqual(a2aReplyModes(modes), { text: false, data: true, supported: true });
    assert.deepEqual(a2aReplyParts(result, modes), [data]);
  }
  const lazy = { toJSON() { throw Error('Unexpected serialization'); } };
  const [part] = a2aReplyParts(lazy, ['application/json'] as const);
  assert.ok(part.kind === 'data' && part.data === lazy);
});

test('A2A errors stay distinct from successful results in every supported mode', () => {
  const error = 'Pickup date unavailable.';
  for (const modes of [undefined, ['text/*'], ['*/*'], ['text/plain', 'application/json']]) {
    assert.deepEqual(a2aReplyParts(error, modes), [{ kind: 'text', text: error }]);
  }
  assert.deepEqual(a2aReplyParts(error, ['application/json']), [{ kind: 'data', data: { error } }]);
});

test('A2A unsupported modes offer a format hint without returning the result', () => {
  const modes = ['text/html', 'application/xml'];
  assert.deepEqual(a2aReplyModes(modes), { text: false, data: false, supported: false });
  assert.deepEqual(a2aReplyParts(result, modes), [{ kind: 'text', text: 'Please request text/plain or application/json.' }]);
  assert.deepEqual(a2aReplyParts('Request JSON for pickup.', modes), [{ kind: 'text', text: 'Request JSON for pickup.' }]);
});

test('A2A handlers can check modes before work and serve one data part on both wire revisions', async () => {
  let calls = 0;
  const gateway = createAgentGateway({
    site: { name: 'Test shop', url: 'https://shop.example' },
    a2a: {
      public: true,
      onMessage(_message, { acceptedOutputModes }) {
        const reply = (value: object | string) => ({
          kind: 'message', messageId: 'reply', role: 'agent', parts: a2aReplyParts(value, acceptedOutputModes),
        });
        if (!a2aReplyModes(acceptedOutputModes).supported) return reply('Request JSON for pickup.');
        calls++;
        return reply(result);
      },
    },
  });
  async function send(version: '0.3' | '1.0', mode: string) {
    const modern = version === '1.0';
    const message = modern
      ? { role: 'ROLE_USER', messageId: 'test', parts: [{ text: 'pickup' }] }
      : { kind: 'message', role: 'user', messageId: 'test', parts: [{ kind: 'text', text: 'pickup' }] };
    const response = await gateway.handle(new Request('https://shop.example/a2a', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': version },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: modern ? 'SendMessage' : 'message/send',
        params: { message, configuration: { acceptedOutputModes: [mode] } },
      }),
    }));
    assert.equal(response.status, 200);
    const body = await response.json();
    return modern ? body.result.message.parts : body.result.parts;
  }
  assert.deepEqual(await send('0.3', 'audio/mpeg'), [{ kind: 'text', text: 'Request JSON for pickup.' }]);
  assert.equal(calls, 0);
  assert.deepEqual(await send('0.3', 'application/json'), [data]);
  assert.deepEqual(await send('1.0', 'application/json'), [{ data: result }]);
  assert.equal(calls, 2);
});
