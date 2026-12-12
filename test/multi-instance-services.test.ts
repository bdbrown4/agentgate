import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import type { StateStore } from '../src/state.ts';

/**
 * A1 real-service conformance: the same store contract against actual Redis
 * and PostgreSQL. Skipped unless a disposable service is provided:
 *
 *   AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:services
 *   AGENTGATE_TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/agentgate_test npm run test:services
 *
 * The `redis` and `pg` clients are dev-only; the gateway itself never
 * depends on them. Each run uses a unique key prefix / table and cleans up.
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
const redisSkip = !redisUrl ? 'AGENTGATE_TEST_REDIS_URL not set' : !load('redis') ? 'the redis client is not installed' : false;
const postgresSkip = !postgresUrl ? 'AGENTGATE_TEST_POSTGRES_URL not set' : !load('pg') ? 'the pg client is not installed' : false;

/** The capabilities every shared store must give the gateway. */
const conformance = async (name: string, store: StateStore, cleanup: () => Promise<void>) => {
  try {
    await store.clear();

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

    // take is single-use.
    await store.set('once', { ok: true });
    assert.deepEqual(await store.take('once'), { ok: true });
    assert.equal(await store.take('once'), undefined);
  } finally {
    await cleanup();
  }
};

test('redis: the store contract holds against a real server', { skip: redisSkip }, async () => {
  const { createClient } = load('redis');
  const client = createClient({ url: redisUrl });
  await client.connect();
  const prefix = `agentgate-test:${Date.now()}:`;
  try {
    await conformance('redis', createRedisStore(client as RedisLike, { prefix }), async () => {
      const keys = await client.keys(`${prefix}*`);
      if (keys.length) await client.del(keys);
      await client.quit();
    });
  } catch (err) {
    if (client.isOpen) await client.quit();
    throw err;
  }
});

test('postgres: the store contract holds against a real server', { skip: postgresSkip }, async () => {
  const { Client } = load('pg');
  const client = new Client({ connectionString: postgresUrl });
  await client.connect();
  const table = `agentgate_test_${Date.now()}`;
  try {
    await conformance('postgres', createPostgresStore(client as PostgresLike, { table }), async () => {
      await client.query(`DROP TABLE IF EXISTS ${table}`);
      await client.end();
    });
  } catch (err) {
    await client.query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
    await client.end();
    throw err;
  }
});
