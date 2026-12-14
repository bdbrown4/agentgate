// ── The operations journal on every supported backend ───────────────
// Ownership, late outcomes, forced retry and 2.0.1 backward compatibility
// must hold on memory, SQLite, Redis and PostgreSQL alike - each backend in
// its own namespace so parallel runs cannot see each other's records.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import { OperationJournal } from '../src/operations.ts';
import type { Principal } from '../src/types.ts';

const require = createRequire(import.meta.url);
const load = (name: string): any => {
  try {
    return require(name);
  } catch {
    return undefined;
  }
};

const alice: Principal = { id: 'alice', name: 'alice', scopes: [], anonymous: false };
const bob: Principal = { id: 'bob', name: 'bob', scopes: [], anonymous: false };
const admin: Principal = { id: 'root', name: 'root', scopes: ['operations:admin'], anonymous: false };

interface Backend {
  name: string;
  store: () => StateStore;
  cleanup?: () => Promise<void>;
  skip?: false | string;
}

// Connections opened by the backend factories, closed in cleanup so the test
// process can exit.
const clients: { redis?: any[]; postgres?: any[] } = {};

const backends = (): Backend[] => {
  const list: Backend[] = [
    { name: 'memory', store: () => new MemoryStore() },
    { name: 'sqlite', store: () => createSqliteStore(new DatabaseSync(':memory:')) },
  ];
  const redisUrl = process.env.AGENTGATE_TEST_REDIS_URL;
  list.push(
    redisUrl && load('redis')
      ? {
          name: 'redis',
          store: () => {
            const client = load('redis').createClient({ url: redisUrl });
            // A closing socket surfaces as an 'error' event; without a
            // listener that is an uncaught exception and the run never exits.
            client.on('error', () => {});
            client.connect().catch(() => undefined);
            (clients.redis ??= []).push(client);
            return createRedisStore(client as RedisLike, { prefix: `agentgate-test:journal:${process.pid}:${Date.now()}:` });
          },
          cleanup: async () => {
            for (const client of clients.redis ?? []) if (client.isOpen) await client.quit().catch(() => client.destroy());
            clients.redis = [];
          },
        }
      : { name: 'redis', store: () => new MemoryStore(), skip: 'AGENTGATE_TEST_REDIS_URL not set or the redis client is not installed' },
  );
  const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;
  list.push(
    postgresUrl && load('pg')
      ? {
          name: 'postgres',
          store: () => {
            const { Pool } = load('pg');
            const pool = new Pool({ connectionString: postgresUrl });
            (clients.postgres ??= []).push(pool);
            return createPostgresStore(pool as PostgresLike, { table: `agentgate_test_journal_${process.pid}_${Date.now()}` });
          },
          cleanup: async () => {
            for (const pool of clients.postgres ?? []) await pool.end();
            clients.postgres = [];
          },
        }
      : { name: 'postgres', store: () => new MemoryStore(), skip: 'AGENTGATE_TEST_POSTGRES_URL not set or the pg client is not installed' },
  );
  return list;
};

for (const backend of backends()) {
  test(`${backend.name}: journal ownership, recovery and 2.0.1 records hold`, { skip: backend.skip }, async () => {
    const store = backend.store();
    const journal = new OperationJournal({ store });

    // Ownership: a record's principal is the rule; a non-owner cannot read it.
    const { record } = await journal.begin({ tool: 'widget', args: { n: 1 }, principal: alice });
    assert.equal(await journal.get(record.id, bob), undefined, 'a non-owner read reveals nothing');
    assert.equal(await journal.status(record.id, bob), undefined);
    await assert.rejects(
      () => journal.cancel(record.id, bob),
      (error: Error) => error.name === 'OperationOwnershipError',
    );
    assert.ok(await journal.get(record.id, alice), 'the owner still sees it');
    assert.ok(await journal.get(record.id, admin), 'the admin capability sees it');

    // Late outcome: a success that lands after a cancel is preserved and
    // marked late rather than lost or silently rejected.
    await journal.start(record.id);
    await journal.cancel(record.id, alice);
    const late = await journal.succeed(record.id);
    assert.equal(late.lateOutcome, true, 'a success after cancel is preserved and marked late');
    assert.equal(late.status, 'succeeded');

    // Retry keeps the lineage: a failed attempt may be retried, a cancelled
    // one only by force, and the record says what it restarted after.
    const { record: second } = await journal.begin({ tool: 'widget', args: { n: 2 }, principal: alice });
    await journal.fail(second.id, 'boom');
    const retried = await journal.retry(second.id, { caller: alice });
    assert.equal(retried.allowed, true);
    assert.equal(retried.record.attempt, 2, 'a retry continues the attempt count');
    const { record: third } = await journal.begin({ tool: 'widget', args: { n: 3 }, principal: alice });
    await journal.cancel(third.id, alice);
    const refused = await journal.retry(third.id, { caller: alice });
    assert.equal(refused.allowed, false);
    assert.match(refused.reason ?? '', /cancelled; use force/);
    const forced = await journal.retry(third.id, { force: true, caller: alice });
    assert.equal(forced.record.restartedFrom, 'cancelled', 'a forced retry records what it restarted after');

    // Backward compatibility: a 2.0.1 record at the legacy key is read and
    // copied forward, never lost.
    const legacy = {
      id: 'legacy-1',
      tool: 'widget',
      principalId: alice.id,
      status: 'succeeded',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      argsHash: 'x',
    };
    await store.set('operations:legacy-1', legacy);
    const migrated = await journal.get('legacy-1', alice);
    assert.equal(migrated?.status, 'succeeded', 'a 2.0.1 record is readable');
    assert.deepEqual(await store.get('operations:op:legacy-1'), legacy, 'it is copied to the new key');
    assert.deepEqual(await store.get('operations:legacy-1'), legacy, 'and never deleted from the old one');

    // Namespaces are disjoint: a lock id can never be read as a record.
    await store.set('operations:lock:collide', 1);
    assert.equal(await journal.get('collide'), undefined, 'a numeric lock is not adopted as a record');

    await store.clear();
    await backend.cleanup?.();
  });
}
