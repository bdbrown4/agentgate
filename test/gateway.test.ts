import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const make = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
});

test('GET /health reports the gateway as ready', async () => {
  const res = await make().handle(new Request('http://localhost/health'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, name: 'Mentor Kitchen Supply' });
});

test('an unknown path is a JSON 404', async () => {
  const res = await make().handle(new Request('http://localhost/nope'));
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'not_found');
});
