import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore } from '../src/state/postgres.ts';
import { createSqliteStore, type SqliteLike } from '../src/state/sqlite.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── the 7-method contract, run against every backend ────────────────

async function conformance(label: string, store: StateStore): Promise<void> {
  await test(`${label}: get/set/delete`, async () => {
    assert.equal(await store.get('missing'), undefined);
    await store.set('k', { hello: 'world' });
    assert.deepEqual(await store.get('k'), { hello: 'world' });
    await store.delete('k');
    assert.equal(await store.get('k'), undefined);
  });

  await test(`${label}: ttl expires on second granularity`, async () => {
    await store.set('ttl', 'v', 0.05);
    assert.equal(await store.get('ttl'), 'v');
    await sleep(120);
    assert.equal(await store.get('ttl'), undefined);
  });

  await test(`${label}: incr is atomic and the ttl applies only to creation`, async () => {
    // Generous margins: test files run in parallel, and a 50 ms window flaked
    // whenever the event loop stalled past the ttl between the sleeps.
    assert.equal(await store.incr('counter', 0.3), 1);
    await sleep(50);
    assert.equal(await store.incr('counter'), 2); // does not extend the window
    await sleep(320);
    assert.equal(await store.incr('counter'), 1); // window reset
  });

  await test(`${label}: take hands the value out exactly once`, async () => {
    await store.set('once', { approval: 1 });
    const [a, b] = await Promise.all([store.take('once'), store.take('once')]);
    assert.deepEqual([a, b].filter((v) => v !== undefined), [{ approval: 1 }]);
    assert.equal(await store.get('once'), undefined);
  });

  await test(`${label}: list filters by prefix and clear empties`, async () => {
    await store.set('a:1', 1);
    await store.set('a:2', 2);
    await store.set('b:1', 3);
    assert.deepEqual((await store.list('a:')).sort(), ['a:1', 'a:2']);
    await store.clear();
    assert.deepEqual(await store.list(), []);
  });
}

// ── memory: the default backend ─────────────────────────────────────

await conformance('memory', new MemoryStore());

test('memory: expired keys are invisible to list and get', async () => {
  const store = new MemoryStore();
  await store.set('gone', 1, 0.01);
  await sleep(30);
  assert.deepEqual(await store.list(), []);
});

// ── redis: BYO client, zero dependency ───────────────────────────────

/** The subset of a redis client the adapter needs; faked here with a Map. */
const fakeRedis = (): RedisLike => {
  const map = new Map<string, { value: string; expiresAt?: number }>();
  const live = (key: string) => {
    const entry = map.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      map.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    async get(key) {
      return live(key)?.value ?? null;
    },
    async set(key, value, ...args: unknown[]) {
      if (args.includes("NX") && live(key)) return null;
      // The adapter uses positional options for a non-node-redis client.
      const ttlMs = args[0] === 'PX' ? Number(args[1]) : args[0] === 'EX' ? Number(args[1]) * 1000 : undefined;
      map.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : undefined });
      return 'OK';
    },
    async del(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) map.delete(key);
      return 1;
    },
    async incr(key) {
      const next = Number(live(key)?.value ?? 0) + 1;
      map.set(key, { value: String(next), expiresAt: live(key)?.expiresAt });
      return next;
    },
    async expire(key, seconds) {
      const entry = map.get(key);
      if (entry) entry.expiresAt = Date.now() + seconds * 1000;
      return 1;
    },
    async pexpire(key, ms) {
      const entry = map.get(key);
      if (entry) entry.expiresAt = Date.now() + ms;
      return 1;
    },
    async getdel(key) {
      const entry = live(key);
      map.delete(key);
      return entry?.value ?? null;
    },
    async scan(cursor, match, pattern) {
      assert.equal(cursor, '0');
      assert.equal(match, 'MATCH');
      const prefix = String(pattern).slice(0, -1);
      return ['0', [...map.keys()].filter((key) => key.startsWith(prefix) && live(key))];
    },
  };
};

await conformance('redis', createRedisStore(fakeRedis(), { prefix: 'gateway:' }));

test('redis: keys are namespaced with the configured prefix', async () => {
  const client = fakeRedis();
  const store = createRedisStore(client, { prefix: 'gw:' });
  await store.set('session:1', 'x');
  assert.equal(await client.get('gw:session:1'), JSON.stringify('x'));
});

// ── sqlite: node:sqlite is built in ──────────────────────────────────

let DatabaseSync: (new (path: string) => SqliteLike) | undefined;
try {
  ({ DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => SqliteLike });
} catch {
  DatabaseSync = undefined;
}

if (DatabaseSync) {
  await conformance('sqlite', createSqliteStore(new DatabaseSync(':memory:')));
}

// ── postgres: BYO client; assert parameterized SQL, never interpolated ──

test('postgres: every value goes through query parameters, never into the SQL string', async () => {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const fakeClient = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (/returning/i.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const store = createPostgresStore(fakeClient, { table: 'gateway_state' });
  await store.get('k');
  await store.set('k', { v: 'x; DROP TABLE gateway_state; --' }, 60);
  await store.delete('k');
  await store.incr('n', 60);
  await store.take('k');
  await store.list('k');
  await store.clear();
  assert.ok(calls.length >= 7);
  for (const call of calls) assert.ok(!call.sql.includes('DROP TABLE'), `value leaked into SQL: ${call.sql}`);
  const setCall = calls.find((c) => /insert into/i.test(c.sql));
  assert.ok(setCall?.params?.some((p) => String(p).includes('DROP TABLE')));
});

test('conditional updates compare JSON values without coercing types or reordering arrays', async () => {
  const store = new MemoryStore();
  const input = {a: [1, true], b: {text: 'bread & 🥖'}};
  await store.set('k', input);
  assert.equal(await store.compareAndSet<unknown>('k', {b:input.b, a:[true, 1]}, 5), false);
  assert.equal(await store.compareAndSet<unknown>('k', {b:input.b, a:[1, 1]}, 5), false);
  assert.equal(await store.compareAndSet<unknown>('k', {b:input.b, a:input.a}, 5), true);
  assert.equal(await store.get('k'), 5);
});
