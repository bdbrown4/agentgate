import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import type { AuthOptions } from '../src/types.ts';

const site = { name: 'Example', url: 'https://shop.example' };
function make(verify: NonNullable<AuthOptions['verify']>, store?: MemoryStore) {
  const gateway = createAgentGateway({
    site,
    auth: { required: true, keys: [{ key: 'static-fixture' }], verify },
    rateLimit: { max: 1, windowMs: 60_000, store },
  });
  return (token: string, remoteAddress = '192.0.2.1') => gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), { remoteAddress });
}

for (const backend of ['memory', 'shared', 'store outage']) {
  test(backend + ': failed credentials share their own window without denying verified users', async t => {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const store = backend === 'memory' ? undefined : new MemoryStore();
    if (store && backend === 'store outage') {
      store.incr = async () => { throw new Error('unavailable'); };
      store.get = async () => { throw new Error('unavailable'); };
    }
    let calls = 0;
    const verify = (token: string) => {
      calls++;
      return token === 'verified' ? { id: 'one', name: 'one', scopes: [], anonymous: false } : undefined;
    };
    const first = make(verify, store);
    const second = backend === 'shared' ? make(verify, store) : first;
    assert.equal((await first('fixture')).status, 401);
    const limited = await second('fixture');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    assert.equal((await second('static-fixture')).status, 200);
    assert.equal((await second('verified')).status, 200);
    assert.equal(calls, 3);
    assert.equal((await second('fixture', '192.0.2.2')).status, 401);
    assert.equal(calls, 4);
    now += 60_000;
    assert.equal((await first('fixture')).status, 401);
    assert.equal(calls, 5);
  });
}

test('in-flight verification is bounded and releases its address slot for the next identity', async () => {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const list = make(async token => {
    calls++;
    await ready;
    return { id: token, name: 'Fixture', scopes: [], anonymous: false };
  });
  const first = list('first');
  try {
    assert.equal((await list('second')).status, 429);
  } finally { release(); }
  assert.equal((await first).status, 200);
  assert.equal((await list('second')).status, 200);
  assert.equal(calls, 2);
});
