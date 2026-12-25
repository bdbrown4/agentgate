import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import type { StateStore } from '../src/state.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Bounded synthetic retention check (Review 4, PAY-15): short-lived request
 * records expire and are cleaned up, while unresolved obligations stay
 * readable. `rows` (when the backend can be inspected) reports what is
 * physically left in storage.
 *
 * The live-state assertion and the expiry assertion are separate phases on
 * purpose: a 1s TTL racing a 100-write/100-read loop is a wall-clock race on a
 * loaded machine, so liveness is measured with a generous TTL (nothing can
 * expire mid-read) and expiry is exercised with short-lived records that are
 * polled down to zero.
 */
const readable = async (store: StateStore, prefix: string, n: number) => {
  let live = 0;
  for (let i = 0; i < n; i++) if ((await store.get(`${prefix}:${i}`)) !== undefined) live++;
  return live;
};

async function retentionCheck(store: StateStore, rows?: () => number): Promise<void> {
  // Live state: long TTLs, so these assertions measure storage and
  // readability, never the clock.
  for (let i = 0; i < 100; i++) await store.set(`req:${i}`, { i }, 60);
  for (let i = 0; i < 10; i++) await store.set(`obligation:${i}`, { i }, 3600);
  assert.equal(await readable(store, 'req', 100), 100, 'while live, every request record is readable');
  assert.equal(await readable(store, 'obligation', 10), 10, 'while live, every obligation is readable');
  if (rows) assert.equal(rows(), 110, 'while live, every record is stored');

  // Expiry: short-lived records next to obligations that outlive them.
  const ttl = 2;
  for (let i = 0; i < 100; i++) await store.set(`short:${i}`, { i }, ttl);
  if (rows) assert.equal(rows(), 210, 'the short-lived records were stored');
  await store.set('short:control', { i: -1 }, ttl);
  assert.notEqual(await store.get('short:control'), undefined, 'a freshly written short-lived record is readable');
  await sleep((ttl + 0.5) * 1000);
  // After expiry: the short-lived records are gone; the obligations are not.
  assert.equal(await readable(store, 'short', 100), 0, 'expired request records are no longer readable');
  assert.equal(await store.get('short:control'), undefined, 'the control record expired too');
  assert.equal(await readable(store, 'obligation', 10), 10, 'unresolved obligations survive the expiry of unrelated records');
  // Cleanup: reading expired keys leaves nothing behind.
  if (rows) assert.equal(rows(), 110, 'expired records are cleaned up, not kept forever');
}

test('memory: expired records are unreadable and unresolved obligations are kept', async () => {
  await retentionCheck(new MemoryStore());
});

test('sqlite: expired rows are cleaned up and unresolved obligations are kept', async () => {
  const client = new DatabaseSync(':memory:');
  const store = createSqliteStore(client);
  await retentionCheck(store, () => {
    const row = client.prepare('SELECT COUNT(*) AS n FROM agentgate_state').get() as { n: number };
    return Number(row.n);
  });
});

const redisUrl = process.env.AGENTGATE_TEST_REDIS_URL;
const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;

test('redis: expired records are unreadable and unresolved obligations are kept', { skip: !redisUrl }, async () => {
  const { createRedisStore } = await import('../src/state/redis.ts');
  const { createClient } = await import('redis');
  const client = createClient({ url: redisUrl });
  // A closing socket surfaces as an 'error' event; without a listener that
  // is an uncaught exception and the run never exits.
  client.on('error', () => {});
  await client.connect();
  try {
    await retentionCheck(createRedisStore(client, { prefix: `r4-retention:${Date.now()}:` }));
  } finally {
    await client.quit().catch(() => client.destroy());
  }
});

test('postgres: expired rows are cleaned up and unresolved obligations are kept', { skip: !postgresUrl }, async () => {
  const { createPostgresStore } = await import('../src/state/postgres.ts');
  const { createRequire } = await import('node:module');
  const pg = createRequire(import.meta.url)('pg') as any;
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  const table = `r4_retention_${Date.now()}`;
  try {
    await retentionCheck(createPostgresStore(client, { table }));
  } finally {
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.end();
  }
});
