import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedisStore } from '../src/state/redis.ts';
import type { RedisLike } from '../src/state/redis.ts';

/** Shared minimal backing store for both client fakes. */
function backing() {
  const map = new Map<string, string>();
  return map;
}

/** A fake shaped like node-redis v4+/v6: booleans isOpen/isReady, SET takes
 *  an options object and EVAL takes { keys, arguments }. It rejects the
 *  positional forms the way the real client does. */
function nodeRedisLike(map = backing()): RedisLike {
  return {
    isOpen: true,
    isReady: true,
    async get(key) { return map.get(key) ?? null; },
    async getDel(key) { const value = map.get(key) ?? null; map.delete(key); return value; },
    async set(key, value, options?: unknown) {
      if (options !== undefined && (typeof options !== 'object' || Array.isArray(options))) {
        throw new TypeError('node-redis SET takes an options object');
      }
      map.set(key, value);
      return 'OK';
    },
    async del(keys) { for (const key of ([] as string[]).concat(keys)) map.delete(key); return 1; },
    async incr(key) { const next = Number(map.get(key) ?? '0') + 1; map.set(key, String(next)); return next; },
    async expire() { return 1; },
    async scan() { return { cursor: '0', keys: [...map.keys()] }; },
    async eval(_script: string, ...rest: unknown[]) {
      if (typeof rest[0] !== 'object' || rest[0] === null || Array.isArray(rest[0])) {
        throw new TypeError('node-redis EVAL takes { keys, arguments }');
      }
      const { keys, arguments: argv } = rest[0] as { keys: string[]; arguments: string[] };
      const current = map.get(keys[0]);
      if (current === undefined || current !== argv[0]) return 0;
      map.set(keys[0], argv[1]);
      return 1;
    },
  } as RedisLike;
}

/** A fake shaped like ioredis: string status, positional SET and EVAL. It
 *  rejects what the real client rejects - a trailing empty/undefined SET
 *  argument or an options object ("ERR syntax error"), and a non-numeric
 *  numkeys on EVAL ("ERR value is not an integer or out of range"). */
function ioredisLike(map = backing()): RedisLike {
  return {
    status: 'ready',
    async get(key) { return map.get(key) ?? null; },
    async getdel(key) { const value = map.get(key) ?? null; map.delete(key); return value; },
    async set(key, value, ...args: unknown[]) {
      if (args.length === 0) { map.set(key, value); return 'OK'; }
      if (args.length === 2 && args[0] === 'PX' && typeof args[1] === 'number') { map.set(key, value); return 'OK'; }
      throw new Error('ERR syntax error');
    },
    async del(keys) { for (const key of ([] as string[]).concat(keys)) map.delete(key); return 1; },
    async incr(key) { const next = Number(map.get(key) ?? '0') + 1; map.set(key, String(next)); return next; },
    async expire() { return 1; },
    async scan() { return ['0', [...map.keys()]]; },
    async eval(_script: string, ...rest: unknown[]) {
      const [numKeys, ...tail] = rest;
      if (typeof numKeys !== 'number') throw new Error('ERR value is not an integer or out of range');
      const keys = tail.slice(0, numKeys) as string[];
      const argv = tail.slice(numKeys) as string[];
      const current = map.get(keys[0]);
      if (current === undefined || current !== argv[0]) return 0;
      map.set(keys[0], argv[1]);
      return 1;
    },
  } as RedisLike;
}

test('compareAndSet works with a node-redis-shaped client (options-object SET/EVAL)', async () => {
  const store = createRedisStore(nodeRedisLike());
  await store.set('key', { a: 1 });
  await store.set('ttl', { a: 1 }, 30);
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 2 }), true);
  assert.deepEqual(await store.get('key'), { a: 2 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 3 }), false);
  assert.deepEqual(await store.get('key'), { a: 2 });
});

test('compareAndSet works with an ioredis-shaped client (positional SET/EVAL)', async () => {
  const store = createRedisStore(ioredisLike());
  await store.set('key', { a: 1 });
  await store.set('ttl', { a: 1 }, 30);
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 2 }), true);
  assert.deepEqual(await store.get('key'), { a: 2 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 3 }), false);
});

test('counter windows commit INCR and PEXPIRE in one script with either Redis client', async () => {
  for (const client of [nodeRedisLike(), ioredisLike()]) {
    let calls = 0;
    client.incr = async () => assert.fail('counter escaped the transaction');
    client.eval = async (script, ...args) => {
      assert.match(script, /INCR/);
      assert.match(script, /PEXPIRE/);
      const duration = String(++calls === 1 ? 240 : 3000);
      if (typeof args[0] === 'number') assert.deepEqual(args, [1, 'agentgate:window', duration]);
      else assert.deepEqual(args, [{ keys: ['agentgate:window'], arguments: [duration] }]);
      return calls;
    };
    const store = createRedisStore(client);
    assert.equal(await store.incr('window', 0.24), 1);
    assert.equal(await store.incr('window', 3), 2);
    assert.equal(calls, 2);
  }
});

test('take is single-use through both native get-and-delete methods', async () => {
  for (const [name, make] of [['node-redis', nodeRedisLike], ['ioredis', ioredisLike]] as const) {
    const store = createRedisStore(make());
    assert.equal(store.takeIsAtomic, true, `${name}: native get-and-delete is atomic`);
    await store.set('once', { n: 1 });
    assert.deepEqual(await store.take('once'), { n: 1 }, `${name}: first take wins`);
    assert.equal(await store.take('once'), undefined, `${name}: second take is empty`);
  }
});

test('take flags itself non-atomic without getDel/getdel/EVAL, and still consumes', async () => {
  const { getDel, eval: _eval, ...rest } = nodeRedisLike() as Required<RedisLike>;
  const store = createRedisStore(rest as RedisLike);
  assert.equal(store.takeIsAtomic, false);
  await store.set('once', { n: 2 });
  assert.deepEqual(await store.take('once'), { n: 2 });
  assert.equal(await store.take('once'), undefined);
});

for (const [name, make] of [['node-redis', nodeRedisLike], ['ioredis', ioredisLike]] as const) {
  test(name + ': list follows empty SCAN pages, deduplicates and sorts literal prefix matches', async () => {
    const client = make();
    const namespace = 'team[2]*\\:';
    const prefix = 'task?:';
    const pattern = 'team\\[2\\]\\*\\\\:task\\?:*';
    const largeCursor = '10737418240000000001';
    const cursors: unknown[] = [];
    client.keys = async () => assert.fail('unexpected KEYS command');
    client.scan = async (cursor, ...args) => {
      cursors.push(cursor);
      if (name === 'node-redis') assert.deepEqual(args, [{ MATCH: pattern, COUNT: 128 }]);
      else assert.deepEqual(args, ['MATCH', pattern, 'COUNT', 128]);
      const a = namespace + prefix + 'a';
      const b = namespace + prefix + 'b';
      const next = cursor === '0' ? largeCursor : cursor === largeCursor ? '8' : '0';
      const keys = cursor === '0' ? [b] : cursor === largeCursor ? [] : [a, b, 'other', namespace + 'task1:a'];
      return name === 'node-redis' ? { cursor: next === '0' ? 0 : next, keys } : [next, keys];
    };
    const store = createRedisStore(client, { prefix: namespace });
    assert.deepEqual(await store.list(prefix), ['task?:a', 'task?:b']);
    assert.deepEqual(cursors, ['0', largeCursor, '8']);
  });

  test(name + ': clear bounds deletion batches and stays within its literal namespace', async () => {
    const client = make();
    const prefix = 'shop*:';
    const keys = Array.from({ length: 300 }, (_, i) => prefix + i);
    const deleted: string[] = [];
    client.keys = async () => assert.fail('unexpected KEYS command');
    client.scan = async (cursor, ...args) => {
      const pattern = 'shop\\*:*';
      if (name === 'node-redis') assert.deepEqual(args, [{ MATCH: pattern, COUNT: 128 }]);
      else assert.deepEqual(args, ['MATCH', pattern, 'COUNT', 128]);
      if (cursor === '2') assert.deepEqual(deleted, keys, 'delete each page before fetching the next');
      const page = cursor === '0' ? [...keys, 'shop1:a'] : [prefix + 'last'];
      const next = cursor === '0' ? '2' : '0';
      return name === 'node-redis' ? { cursor: next, keys: page } : [next, page];
    };
    client.del = async (batch) => {
      assert.ok(Array.isArray(batch) && batch.length > 0 && batch.length <= 128);
      deleted.push(...batch);
      return batch.length;
    };
    await createRedisStore(client, { prefix }).clear();
    assert.deepEqual(deleted, [...keys, prefix + 'last']);
  });
}

test('custom clients without SCAN still support individual keys and never fall back to KEYS', async () => {
  const client = nodeRedisLike();
  delete client.scan;
  client.keys = async () => assert.fail('unexpected KEYS command');
  const store = createRedisStore(client);
  await store.set('example', 1);
  await assert.rejects(store.list(), /require a client with SCAN/);
  await assert.rejects(store.clear(), /require a client with SCAN/);
  assert.equal(await store.get('example'), 1);
});
