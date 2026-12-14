// ── PAY-4: the accounting window on real shared stores ──────────────
// The controlled-clock invariants (boundary, rollover, outstanding hold,
// restart, concurrent accounting) run against actual Redis and PostgreSQL,
// not just MemoryStore. Skipped unless a disposable service is provided:
//
//   AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:services
//   AGENTGATE_TEST_POSTGRES_URL=postgres://user:pass@127.0.0.1:5432/agentgate_test npm run test:services

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import type { StateStore } from '../src/state.ts';
import { SpendBudget, BudgetExceededError } from '../src/payments/budget.ts';
import { money, moneyFormat } from '../src/payments/money.ts';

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
const USD = moneyFormat('USD', 2);

/**
 * The controlled-clock invariants against a shared store. Two store
 * instances stand in for two workers/processes over the same service.
 */
const budgetInvariants = async (name: string, first: StateStore, second: StateStore) => {
  const at = { t: 1_000_000_000 };
  const limits = [{ currency: 'USD', decimals: 2, perWindow: 100, windowSeconds: 100 }];
  const budget = (store: StateStore) => new SpendBudget({ store, limits, now: () => at.t });

  // Boundary and rollover: settled spend counts to the end of its window.
  const a = budget(first);
  await a.reserve({ id: `${name}:r1`, principalId: 'ben', operationId: 'op1', amount: money(80, USD) });
  await a.settle(`${name}:r1`);
  at.t += 99_000;
  assert.equal(await a.windowTotal('USD'), 80, `${name}: settled spend is kept inside the window`);
  await assert.rejects(
    a.reserve({ id: `${name}:r2`, principalId: 'ben', operationId: 'op2', amount: money(30, USD) }),
    BudgetExceededError,
    `${name}: the cap holds at the window boundary`,
  );
  at.t += 65_000;
  assert.equal(await a.windowTotal('USD'), 0, `${name}: the window rolled over`);
  assert.equal((await a.reserve({ id: `${name}:r3`, principalId: 'ben', operationId: 'op3', amount: money(30, USD) })).state, 'held');

  // Outstanding obligations: a live hold still counts after the rollover.
  await a.reserve({ id: `${name}:h1`, principalId: 'ben', operationId: 'op4', amount: money(60, USD) });
  at.t += 130_000;
  assert.equal(await a.windowTotal('USD'), 90, `${name}: the hold still counts in the next window`);
  await assert.rejects(
    a.reserve({ id: `${name}:h2`, principalId: 'ben', operationId: 'op5', amount: money(20, USD) }),
    BudgetExceededError,
    `${name}: the outstanding hold blocks the cap`,
  );

  // Restart: a new budget over the same store sees holds and settled spend.
  const restarted = budget(second);
  assert.equal(await restarted.windowTotal('USD'), 90, `${name}: a restarted budget sees the same totals`);

  // Free the phase-1 holds so the concurrency phase starts from an empty window.
  await restarted.release(`${name}:r3`);
  await restarted.release(`${name}:h1`);

  // Concurrent accounting across two workers never overspends the cap.
  const at2 = { t: 2_000_000_000 };
  const workers = [
    new SpendBudget({ store: first, limits, now: () => at2.t }),
    new SpendBudget({ store: second, limits, now: () => at2.t }),
  ];
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, index) =>
      workers[index % 2].reserve({ id: `${name}:c${index}`, principalId: 'ben', operationId: `cop${index}`, amount: money(40, USD) }),
    ),
  );
  const held = results.filter((entry) => entry.status === 'fulfilled').length;
  assert.ok(held >= 1, `${name}: at least one reservation wins`);
  const total = await workers[0].windowTotal('USD');
  assert.ok(total <= 100, `${name}: window total ${total} must not exceed the cap`);
  assert.equal(total, held * 40, `${name}: every counted cent is an acknowledged hold`);
};

const redisClientLib = load('redis') ? 'redis' : load('ioredis') ? 'ioredis' : undefined;
const redisSkip = !redisUrl ? 'AGENTGATE_TEST_REDIS_URL not set' : !redisClientLib ? 'no redis client installed' : false;

const redisTest = (lib: 'redis' | 'ioredis') => {
  test(`redis (${lib}): the accounting window holds on a real server`, { skip: redisSkip }, async () => {
    const prefix = `agentgate-budget:${lib}:${Date.now()}:`;
    let clients: any[];
    let close: () => Promise<void>;
    if (lib === 'redis') {
      const { createClient } = load('redis');
      clients = [createClient({ url: redisUrl }), createClient({ url: redisUrl })];
      // A closing socket surfaces as an 'error' event; without a listener
      // that is an uncaught exception and the run never exits.
      clients.forEach((client) => client.on('error', () => {}));
      await Promise.all(clients.map((client) => client.connect()));
      close = async () => { for (const client of clients) if (client.isOpen) await client.quit().catch(() => client.destroy()); };
    } else {
      const Redis = load('ioredis');
      clients = [new Redis(redisUrl), new Redis(redisUrl)];
      close = async () => { for (const client of clients) client.disconnect(); };
    }
    const stores = clients.map((client) => createRedisStore(client as RedisLike, { prefix }));
    try {
      await budgetInvariants(`redis/${lib}`, stores[0], stores[1]);
    } finally {
      for (const key of await stores[0].list()) await stores[0].delete(key);
      await close();
    }
  });
};
redisTest('redis');
redisTest('ioredis');

const postgresSkip = !postgresUrl ? 'AGENTGATE_TEST_POSTGRES_URL not set' : !load('pg') ? 'the pg client is not installed' : false;

test('postgres: the accounting window holds on a real server', { skip: postgresSkip }, async () => {
  const { Pool } = load('pg');
  const table = `agentgate_budget_${Date.now()}`;
  // A pool, not one connection: the concurrent phase runs queries in parallel.
  const pool = new Pool({ connectionString: postgresUrl, max: 4 });
  try {
    const stores = [createPostgresStore(pool as PostgresLike, { table }), createPostgresStore(pool as PostgresLike, { table })];
    await budgetInvariants('postgres', stores[0], stores[1]);
  } finally {
    await pool.query(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
    await pool.end();
  }
});
