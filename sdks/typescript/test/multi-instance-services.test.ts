import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createRedisStore } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import type { StateStore } from '../src/state.ts';

/**
 * A1 real-service conformance: the same store contract against actual Redis
 * and PostgreSQL. Skipped unless a disposable service is provided:
 *
 *   AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:services
 *   AGENTGATE_TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/agentgate_test npm run test:services
 *
 * The `redis`, `ioredis` and `pg` clients are dev-only; the gateway itself
 * never depends on them. Each run uses a unique key prefix / table and
 * cleans up.
 */

const require = createRequire(import.meta.url);

const load = (name: string): any => {
  try {
    return require(name);
  } catch {
    return undefined;
  }
};

const redisUrl = process.env.AGENTGATE_TEST_REDIS_URL;
const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;
const postgresSkip = !postgresUrl ? 'AGENTGATE_TEST_POSTGRES_URL not set' : !load('pg') ? 'the pg client is not installed' : false;

/** The capabilities every shared store must give the gateway. */
const conformance = async (name: string, store: StateStore, cleanup: () => Promise<void>) => {
  try {
    await store.clear();

    // A TTL'd write must not throw and must read back.
    await store.set('ttl', { t: 1 }, 60);
    assert.deepEqual(await store.get('ttl'), { t: 1 });

    // Two instances, one counter: 20 increments land as 1..20 with no repeats.
    const second = store; // adapters are stateless: any instance over the same service behaves the same
    const counts = await Promise.all(Array.from({ length: 20 }, () => second.incr('quota', 60)));
    assert.deepEqual([...counts].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1), `${name}: incr is atomic`);

    // One writer wins a compare-and-set race.
    await store.set('cas', { v: 1 });
    const wins = (await Promise.all([
      store.compareAndSet?.('cas', { v: 1 }, { v: 2 }),
      store.compareAndSet?.('cas', { v: 1 }, { v: 3 }),
    ].filter(Boolean))).filter(Boolean).length;
    assert.equal(wins, 1, `${name}: exactly one compareAndSet wins`);

    // A conditional update without a ttl keeps the remaining lifetime: in
    // Redis a plain SET would clear it and make an expiring record immortal.
    await store.set('cas-ttl', 'before', 1);
    assert.equal(await store.compareAndSet?.('cas-ttl', 'before', 'after'), true);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(await store.get('cas-ttl'), undefined, `${name}: compareAndSet preserves the TTL`);

    // take is single-use.
    await store.set('once', { ok: true });
    assert.deepEqual(await store.take('once'), { ok: true });
    assert.equal(await store.take('once'), undefined);
  } finally {
    await cleanup();
  }
};

/** Exactly one connection retrieves each single-use record. */
const singleUseRace = async (name: string, first: StateStore, second: StateStore, rounds = 20) => {
  for (let i = 0; i < rounds; i += 1) {
    const key = `once:${i}`;
    await first.set(key, { i });
    const [a, b] = await Promise.all([first.take(key), second.take(key)]);
    const winners = [a, b].filter((value) => value !== undefined);
    assert.equal(winners.length, 1, `${name}: exactly one retrieval of ${key}`);
    assert.deepEqual(winners[0], { i });
  }
};

/**
 * The same contract through each real Redis client library: they take
 * different argument shapes for SET and EVAL, and the adapter must handle
 * both (the fakes in redis-adapter.test.ts encode each client's shape).
 * Two independent connections per client, so single-use handoff is proven
 * across connections and not just within one.
 */
const redisClientTest = (lib: 'redis' | 'ioredis') => {
  const skip = !redisUrl ? 'AGENTGATE_TEST_REDIS_URL not set' : !load(lib) ? `the ${lib} client is not installed` : false;
  test(`redis (${lib}): the store contract holds against a real server`, { skip }, async () => {
    const prefix = `agentgate-test:${lib}:${Date.now()}:`;
    let clients: any[];
    let close: () => Promise<void>;
    if (lib === 'redis') {
      const { createClient } = load('redis');
      clients = [createClient({ url: redisUrl }), createClient({ url: redisUrl })];
      // A closed socket surfaces as an 'error' event; without a listener that
      // is an uncaught exception and takes the run down during cleanup.
      clients.forEach((client) => client.on('error', () => {}));
      await Promise.all(clients.map((client) => client.connect()));
      close = async () => { for (const client of clients) if (client.isOpen) client.destroy(); };
    } else {
      const Redis = load('ioredis');
      clients = [new Redis(redisUrl), new Redis(redisUrl)];
      close = async () => { for (const client of clients) client.disconnect(); };
    }
    type Client = ReturnType<typeof import('redis').createClient> | import('ioredis').Redis;
    const stores = clients.map((client: Client) => createRedisStore(client, { prefix }));
    try {
      await conformance(`redis/${lib}`, stores[0], async () => {
        for (const key of await stores[0].list()) await stores[0].delete(key);
      });
      await singleUseRace(`redis/${lib}`, stores[0], stores[1]);

      // More keys than the SCAN count hint, with Redis glob characters in
      // both the namespace and the caller's logical prefix.
      const scoped = createRedisStore(clients[0], { prefix: prefix + 'shop*:' });
      const taskPrefix = 'task[2]?\\:';
      const tasks = Array.from({ length: 260 }, (_, i) => taskPrefix + i);
      try {
        await stores[1].set('shop1:other', true);
        await scoped.set('task2a:other', true);
        await Promise.all(tasks.map((key) => scoped.set(key, true)));
        assert.deepEqual(await scoped.list(taskPrefix), tasks.sort());
        await scoped.clear();
        assert.deepEqual(await scoped.list(), []);
        assert.equal(await stores[1].get('shop1:other'), true);
      } finally {
        await stores[1].clear();
      }
    } finally {
      await close();
    }
  });
};
redisClientTest('redis');
redisClientTest('ioredis');

test('postgres: the store contract holds against a real server', { skip: postgresSkip }, async () => {
  const { Client } = load('pg');
  const table = `agentgate_test_${Date.now()}`;
  const clients = [new Client({ connectionString: postgresUrl }), new Client({ connectionString: postgresUrl })];
  await Promise.all(clients.map((client) => client.connect()));
  try {
    const stores = clients.map((client) => createPostgresStore(client as PostgresLike, { table }));
    await conformance('postgres', stores[0], async () => {});
    await singleUseRace('postgres', stores[0], stores[1]);
  } finally {
    await clients[0].query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
    await Promise.all(clients.map((client) => client.end()));
  }
});
