import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { ApprovalGate, approvalPage, hashArguments } from '../src/approval.ts';
import { MemoryStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createPostgresStore } from '../src/state/postgres.ts';

const actor = { id: 'caller', name: 'Test', anonymous: false, scopes: [] };

test('a parsed payment date, URL or bigint cannot silently change after consent', async () => {
  const store = new MemoryStore();
  const gate = new ApprovalGate({ store, url: id => id, ttlMs: 60000.25,
    describe: () => 'Known\u202evalue', onRequest: async () => { throw new Error('offline'); } });
  const args = { at: new Date('2026-01-02T01:00:00Z'), url: new URL('https://shop.example/'), account: 2n ** 60n };
  const result = await gate.check(actor, 'transfer', args);
  assert.equal(result.kind, 'pending');
  const row = (await gate.get(result.id))!;
  assert.ok(Number.isSafeInteger(row.expiresAt));
  assert.match(approvalPage(row), /Known\\u202evalue/);
  assert.match(approvalPage(row), /1152921504606846976/);
  assert.match(approvalPage(row), /2026-01-02T01:00:00/);
  assert.match(approvalPage(row), /shop.example/);
  await gate.decide(result.id, 'approve');
  for (const change of [{ at: new Date(0) }, { url: new URL('https://other.example/') },
    { account: args.account + 1n }, { account: String(args.account) }]) {
    assert.equal((await gate.check(actor, 'transfer', { ...args, ...change })).kind, 'pending');
  }
  assert.equal((await gate.check(actor, 'transfer', args)).kind, 'approved');
  for (const item of [new Set([1]), new Map([[1, 'v']]), NaN, Infinity]) {
    assert.throws(() => hashArguments({ item }));
  }
  await assert.rejects(gate.check(actor, 'transfer', { item: Number.MAX_SAFE_INTEGER + 1 }), /safe integers/);
  assert.equal(hashArguments({ b: 1, a: 2 }), hashArguments({ a: 2, b: 1 }));
});

test('a slot cleanup interruption does not erase a committed decision audit', async () => {
  class Store extends MemoryStore {
    fail = false;
    override async get<T>(key: string): Promise<T | undefined> {
      if (this.fail && key.startsWith('approval-pending:')) throw new Error('unavailable');
      return super.get<T>(key);
    }
  }
  const store = new Store();
  const events: unknown[] = [];
  const gate = new ApprovalGate({ store, url: id => id, onEvent: e => events.push(e) });
  const approval = await gate.check(actor, 'check', {});
  assert.equal(approval.kind, 'pending');
  store.fail = true;
  assert.equal((await gate.decide(approval.id, 'approve'))?.status, 'granted');
  assert.equal(events.length, 1);
});

test('SQLite reports a refused commit before handing out a RETURNING row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-lock-'));
  const path = join(dir, 'store.db');
  const a = new DatabaseSync(path), b = new DatabaseSync(path);
  try {
    const store = createSqliteStore(a, { busyTimeoutMs: 1 });
    await store.set('approval', { ok: true });
    b.exec('BEGIN; SELECT * FROM agentgate_state');
    await assert.rejects(store.take('approval'), /locked|busy/i);
    await assert.rejects(store.add!('claim', 1), /locked|busy/i);
    await assert.rejects(store.incr('counter'), /locked|busy/i);
    b.exec('ROLLBACK');
    assert.deepEqual(await store.getMany!(['missing', 'approval', 'approval']), [undefined, {ok:true}, {ok:true}]);
    assert.deepEqual(await store.take('approval'), { ok: true });
    assert.equal(await store.take('approval'), undefined);
    assert.equal(await store.add!('claim', 1), true);
    assert.equal(await store.incr('counter'), 1);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true });
  }
});

test('PostgreSQL retries interrupted startup and does not require CREATE on a provisioned table', async () => {
  let fail = true;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      assert.doesNotMatch(sql, /CREATE TABLE/);
      if (fail) { fail = false; throw new Error('initial connection unavailable'); }
      return { rows: sql.includes('to_regclass') ? [{ name: 'existing' }] : [] };
    },
  });
  const store = createPostgresStore(client);
  await assert.rejects(store.get('item'), /unavailable/);
  client.emit('error', new Error('closed'));
  assert.deepEqual(await store.getMany!(['item']), [undefined]);
});
