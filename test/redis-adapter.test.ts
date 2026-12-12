import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRedisStore } from '../src/state/redis.ts';
import type { RedisLike } from '../src/state/redis.ts';

/** Shared minimal backing store for both client fakes. */
function backing() {
  const map = new Map<string, string>();
  return map;
}

/** A fake shaped like node-redis v4+/v6: booleans isOpen/isReady and an
 *  options-object EVAL signature. The positional EVAL form throws the same
 *  TypeError the real client throws, because that is what it does. */
function nodeRedisLike(map = backing()): RedisLike {
  return {
    isOpen: true,
    isReady: true,
    async get(key) { return map.get(key) ?? null; },
    async set(key, value) { map.set(key, value); return 'OK'; },
    async del(keys) { for (const key of ([] as string[]).concat(keys)) map.delete(key); return 1; },
    async incr(key) { const next = Number(map.get(key) ?? '0') + 1; map.set(key, String(next)); return next; },
    async expire() { return 1; },
    async keys() { return [...map.keys()]; },
    async eval(_script: string, ...rest: unknown[]) {
      if (Array.isArray(rest[0])) {
        throw new TypeError('"arguments[3]" must be of type "string | Buffer", got function instead.');
      }
      const { keys, arguments: argv } = rest[0] as { keys: string[]; arguments: string[] };
      const current = map.get(keys[0]);
      if (current === undefined || current !== argv[0]) return 0;
      if (argv[2] !== '') map.set(keys[0], argv[1]);
      else map.set(keys[0], argv[1]);
      return 1;
    },
  } as RedisLike;
}

/** A fake shaped like ioredis: string status, positional EVAL signature. */
function ioredisLike(map = backing()): RedisLike {
  return {
    status: 'ready',
    async get(key) { return map.get(key) ?? null; },
    async set(key, value) { map.set(key, value); return 'OK'; },
    async del(keys) { for (const key of ([] as string[]).concat(keys)) map.delete(key); return 1; },
    async incr(key) { const next = Number(map.get(key) ?? '0') + 1; map.set(key, String(next)); return next; },
    async expire() { return 1; },
    async keys() { return [...map.keys()]; },
    async eval(_script: string, keys: string[], argv: Array<string | number>) {
      const current = map.get(keys[0]);
      if (current === undefined || current !== argv[0]) return 0;
      map.set(keys[0], String(argv[1]));
      return 1;
    },
  } as RedisLike;
}

test('compareAndSet works with a node-redis-shaped client (options-object EVAL)', async () => {
  const store = createRedisStore(nodeRedisLike());
  await store.set('key', { a: 1 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 2 }), true);
  assert.deepEqual(await store.get('key'), { a: 2 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 3 }), false);
  assert.deepEqual(await store.get('key'), { a: 2 });
});

test('compareAndSet works with an ioredis-shaped client (positional EVAL)', async () => {
  const store = createRedisStore(ioredisLike());
  await store.set('key', { a: 1 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 2 }), true);
  assert.deepEqual(await store.get('key'), { a: 2 });
  assert.equal(await store.compareAndSet!('key', { a: 1 }, { a: 3 }), false);
});
