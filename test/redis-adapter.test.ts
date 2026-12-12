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
    async keys() { return [...map.keys()]; },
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
    async keys() { return [...map.keys()]; },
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
