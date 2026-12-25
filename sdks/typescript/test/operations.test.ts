// Tests for the operation journal: idempotent begin, single-winner transitions,
// uncertain outcomes, reconciliation, cancellation and retry rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OperationJournal, OperationConflictError, OperationTransitionError, DOWNGRADE_FENCE, isDowngradeFence, type OperationRecord } from '../src/operations.ts';
import { migrateOperations, runOperationsMigrate, MIGRATE_REFUSED } from '../src/operations-migrate.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { MemoryStore } from '../src/state.ts';
import type { Principal } from '../src/types.ts';

const alice: Principal = { id: 'key:alice', name: 'alice', scopes: [], anonymous: false };
const journal = () => new OperationJournal({ store: new MemoryStore() });

test('begin is idempotent for the same id and arguments', async () => {
  const j = journal();
  const first = await j.begin({ id: 'op-1', tool: 'quote', args: { qty: 1 }, principal: alice });
  const second = await j.begin({ id: 'op-1', tool: 'quote', args: { qty: 1 }, principal: alice });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.record.attempt, 1);
});

test('the same id with different arguments is a conflict, not a second operation', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'quote', args: { qty: 1 }, principal: alice });
  await assert.rejects(() => j.begin({ id: 'op-1', tool: 'quote', args: { qty: 2 }, principal: alice }), OperationConflictError);
});

test('a double start has exactly one winner', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'quote', args: {}, principal: alice });
  const results = await Promise.allSettled([j.start('op-1'), j.start('op-1')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof OperationTransitionError);
});

test('a disconnect after the upstream may have committed is reconciled, not guessed', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: { amount: 10 }, principal: alice, upstreamIdempotent: false });
  await j.start('op-1');
  await j.markUnknown('op-1', 'socket closed after request was sent');
  assert.equal(await j.status('op-1'), 'unknown');
  // Without upstream idempotency a blind retry could double-charge:
  const refused = await j.retry('op-1');
  assert.equal(refused.allowed, false);
  assert.match(refused.reason, /reconcile/);
  await j.reconcile('op-1', { status: 'succeeded', resultRef: 'receipt:123' });
  const record = await j.get('op-1');
  assert.equal(record?.status, 'reconciled');
  assert.equal(record?.reconciledAs, 'succeeded');
  assert.equal(record?.resultRef, 'receipt:123');
});

test('an idempotent upstream may be retried while unknown (same idempotency key)', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: { amount: 10 }, principal: alice, upstreamIdempotent: true });
  await j.start('op-1');
  await j.markUnknown('op-1');
  const retry = await j.retry('op-1');
  assert.equal(retry.allowed, true);
  assert.equal(retry.record.attempt, 2);
  assert.equal(retry.record.status, 'pending');
});

test('concurrent retries bump the attempt once', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'quote', args: {}, principal: alice });
  await j.start('op-1');
  await j.fail('op-1', 'upstream said no');
  const results = await Promise.allSettled([j.retry('op-1'), j.retry('op-1')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value.allowed).length, 1);
  assert.equal((await j.get('op-1'))?.attempt, 2);
});

test('cancellation is final unless forced', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'quote', args: {}, principal: alice });
  await j.cancel('op-1');
  assert.equal(await j.status('op-1'), 'cancelled');
  assert.equal((await j.retry('op-1')).allowed, false);
  const forced = await j.retry('op-1', { force: true });
  assert.equal(forced.allowed, true);
  assert.equal(forced.record.status, 'pending');
  await j.start('op-1');
  await j.succeed('op-1');
  await assert.rejects(() => j.cancel('op-1'), OperationTransitionError); // a finished operation cannot be cancelled
});

test('a succeeded operation never restarts', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'quote', args: {}, principal: alice });
  await j.start('op-1');
  await j.succeed('op-1', 'result:1');
  assert.equal((await j.retry('op-1')).allowed, false);
  await assert.rejects(() => j.start('op-1'), OperationTransitionError);
});

test('status lookup of an unknown id is undefined', async () => {
  assert.equal(await journal().status('never-seen'), undefined);
});

test('an unknown outcome cannot be cancelled away - a late success stays reconcilable', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'pay', args: {}, principal: alice });
  await j.start('op-1');
  await j.markUnknown('op-1', 'connection lost after dispatch');
  // The upstream may have committed: cancel() would erase the only record of it.
  await assert.rejects(() => j.cancel('op-1'), OperationTransitionError);
  assert.equal(await j.status('op-1'), 'unknown');
  await j.reconcile('op-1', { status: 'succeeded', resultRef: 'provider:tx-1' });
  assert.equal(await j.status('op-1'), 'reconciled');
});

test('begin releases its creation lock so a retry is never blocked by it', async () => {
  const store = new MemoryStore();
  const j = new OperationJournal({ store });
  await j.begin({ id: 'op-1', tool: 'quote', args: {}, principal: alice });
  assert.deepEqual(await store.list('operations:lock:'), []);
});

// ── JOURNAL regressions (2.0.2 re-check) ─────────────────────────────
// Independently constructed from the finding text: disjoint namespaces with
// migration, authenticated ownership on caller-facing paths, a separate admin
// capability, preserved late outcomes and a non-silent forced retry.

const bob: Principal = { id: 'key:bob', name: 'bob', scopes: [], anonymous: false };
const admin: Principal = { id: 'key:ops', name: 'ops', scopes: ['operations:admin'], anonymous: false };

test('JOURNAL: records and creation locks live in disjoint namespaces', async () => {
  const store = new MemoryStore();
  const j = new OperationJournal({ store });
  // In 2.0.1 the record for id 'lock:x' and the lock of id 'x' were the same key.
  const a = await j.begin({ id: 'lock:x', tool: 'quote', args: {}, principal: alice });
  const b = await j.begin({ id: 'x', tool: 'quote', args: {}, principal: alice });
  assert.equal(a.created, true);
  assert.equal(b.created, true);
  assert.equal((await j.get('lock:x'))?.id, 'lock:x');
  assert.equal((await j.get('x'))?.id, 'x');
  assert.deepEqual(await store.list('operations:lock:'), [], 'no creation lock outlives begin()');
});

test('JOURNAL: the 2.0.1 key is a one-way copy - later transitions never reach it, so mixed versions are unsupported', async () => {
  const store = new MemoryStore();
  const legacy = (id: string) => ({
    id,
    tool: 'charge',
    principalId: alice.id,
    argsHash: 'hash:1',
    status: 'unknown' as const,
    attempt: 1,
    upstreamIdempotent: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  for (const [id, outcome] of [['op-ok', 'succeeded'], ['op-bad', 'failed']] as const) {
    await store.set(`operations:${id}`, legacy(id)); // exactly where 2.0.1 wrote it
    const first = new OperationJournal({ store });
    assert.equal((await first.get(id))?.status, 'unknown');
    assert.deepEqual(await store.get(`operations:op:${id}`), legacy(id), 'copied forward to the op: namespace');
    // The candidate reconciles; the 2.0.1 key keeps the pre-reconciliation record.
    await first.reconcile(id, { status: outcome, resultRef: outcome === 'succeeded' ? 'receipt:9' : undefined });
    assert.equal((await first.get(id))?.status, 'reconciled');
    assert.equal((await store.get(`operations:${id}`) as any)?.status, 'unknown', 'a 2.0.1 reader still sees unknown - the copy does not synchronize');
  }
  // And a 2.0.1 reader never sees an operation created by this version at all.
  const j = new OperationJournal({ store });
  await j.begin({ id: 'op-new', tool: 'charge', args: {}, principal: alice });
  assert.equal(await store.get('operations:op-new'), undefined, 'nothing is written to the 2.0.1 namespace');
});

test('JOURNAL: a legacy creation lock is never adopted as a record', async () => {
  const store = new MemoryStore();
  await store.set('operations:lock:op-1', 1); // the shape of a 2.0.1 creation lock
  const j = new OperationJournal({ store });
  assert.equal(await j.get('lock:op-1'), undefined);
  assert.equal(await store.get('operations:op:lock:op-1'), undefined, 'nothing was migrated');
});

test('JOURNAL: caller-facing reads, cancel and retry are bound to ownership; admin is separate', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: {}, principal: alice });
  await j.start('op-1');
  // Another principal cannot even learn that it exists.
  assert.equal(await j.get('op-1', bob), undefined);
  assert.equal(await j.status('op-1', bob), undefined);
  await assert.rejects(() => j.cancel('op-1', bob), (error: Error) => error.name === 'OperationOwnershipError');
  await assert.rejects(() => j.retry('op-1', { caller: bob }), (error: Error) => error.name === 'OperationOwnershipError');
  assert.equal(await j.status('op-1'), 'running', 'a refused caller changed nothing');
  // The owner can.
  assert.equal(await j.status('op-1', alice), 'running');
  await j.cancel('op-1', alice);
  assert.equal(await j.status('op-1'), 'cancelled');
  // Administration is an explicit capability, not ownership.
  const restarted = await j.retry('op-1', { force: true, caller: admin });
  assert.equal(restarted.allowed, true);
  assert.equal(await j.status('op-1'), 'pending');
});

test('JOURNAL: a late success after cancellation is preserved', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: {}, principal: alice });
  await j.start('op-1');
  await j.cancel('op-1');
  const late = await j.succeed('op-1', 'provider:tx-late');
  assert.equal(late.status, 'succeeded');
  assert.equal(late.lateOutcome, true);
  assert.equal(late.resultRef, 'provider:tx-late');
});

test('JOURNAL: a forced retry of a cancelled operation keeps the restart audit trail', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: {}, principal: alice });
  await j.start('op-1');
  await j.cancel('op-1');
  const forced = await j.retry('op-1', { force: true });
  assert.equal(forced.allowed, true);
  assert.equal(forced.record.restartedFrom, 'cancelled');
  assert.match(forced.reason, /may already have taken effect/);
});

// ── Re-check 2.0.2 finding 1: rollback to 2.0.1 must never re-capture ─
// Candidate-only regression tests for the downgrade fence and the refusing
// migration tool. The released-package round trip against the published
// 2.0.1 build lives in the evidence folder (it needs the old build).

const snapshot = async (store: MemoryStore) => {
  const out: Record<string, unknown> = {};
  for (const key of (await store.list('')).sort()) out[key] = await store.get(key);
  return JSON.stringify(out);
};

const payInput = (principal: Principal, idempotencyKey: string) => ({
  principal: { ...principal, scopes: ['payments:pay'] },
  action: 'tool:widget',
  merchant: 'Test',
  tool: 'widget',
  idempotencyKey,
  total: money(299, moneyFormat('USD', 2)),
  items: [{ id: 'widget', quantity: 1, unit: money(299, moneyFormat('USD', 2)) }],
});

test('ROLLBACK: forward migration copies 2.0.1 records only, keeps the source and is idempotent', async () => {
  const store = new MemoryStore();
  const legacy = { id: 'pay:before', tool: 'pay', principalId: alice.id, argsHash: 'h', status: 'succeeded', attempt: 1, upstreamIdempotent: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  await store.set('operations:pay:before', legacy);
  await store.set('operations:lock:pay:x', 1); // a 2.0.1 creation lock
  const first = await migrateOperations(store, { to: 'op', apply: true });
  assert.equal(first.copied, 1);
  assert.deepEqual(await store.get('operations:op:pay:before'), legacy);
  assert.deepEqual(await store.get('operations:pay:before'), legacy, 'the source is never deleted');
  assert.equal(await store.get('operations:op:lock:pay:x'), undefined, 'locks are never migrated');
  const again = await migrateOperations(store, { to: 'op', apply: true });
  assert.equal(again.copied, 0, 'idempotent');
});

test('ROLLBACK: refused with nothing written once this version created a payment - settled, failed, unresolved and in flight', async () => {
  const store = new MemoryStore();
  const journal = new OperationJournal({ store });
  const sandbox = new SandboxMethod({ behaviors: ['capture', 'fail-before', 'fail-ambiguous'] });
  const engine = new PaymentsEngine({ store, journal, host: { methods: [sandbox] } });
  assert.equal((await engine.pay(payInput(alice, 'settled'))).result, 'paid');
  assert.equal((await engine.pay(payInput(alice, 'failed'))).result, 'failed');
  assert.equal((await engine.pay(payInput(alice, 'unresolved'))).result, 'needs-reconcile');
  // Two owners, one client key: 2.0.1 could only represent one of them.
  assert.equal((await engine.pay(payInput(bob, 'settled'))).result, 'paid');
  // An operation still in flight when the instance stopped.
  await journal.begin({ id: 'pay2:scope:pending', tool: 'pay', args: {}, principal: alice });

  const before = await snapshot(store);
  const lines: string[] = [];
  const result = await migrateOperations(store, { to: 'legacy', apply: true, log: (line) => lines.push(line) });
  assert.equal(result.applied, false);
  assert.equal(result.copied, 0);
  assert.deepEqual(result.blocked.map((entry) => entry.state).sort(), ['failed', 'in-flight', 'settled', 'settled', 'unresolved']);
  assert.ok(result.blocked.every((entry) => entry.id.startsWith('pay2:')));
  assert.match(lines[0]!, /^REFUSED/);
  assert.equal(await snapshot(store), before, 'nothing was written');
});

test('ROLLBACK: the CLI exits 3 with the reason on stderr and leaves the SQLite journal untouched', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-rollback-'));
  const file = join(dir, 'operations.db');
  const db = new DatabaseSync(file);
  const store = createSqliteStore(db);
  const engine = new PaymentsEngine({ store, journal: new OperationJournal({ store }), host: { methods: [new SandboxMethod()] } });
  assert.equal((await engine.pay(payInput(alice, 'after'))).result, 'paid');
  db.close();
  const bytes = readFileSync(file);

  const out: string[] = [];
  const err: string[] = [];
  const code = await runOperationsMigrate(['--store', 'sqlite', '--file', file, '--to', 'legacy', '--apply'], { out: (l) => out.push(l), err: (l) => err.push(l) });
  assert.equal(code, MIGRATE_REFUSED);
  assert.equal(code, 3);
  assert.match(err.join('\n'), /REFUSED[\s\S]*Nothing was written/);
  assert.deepEqual(readFileSync(file), bytes, 'the journal file is byte-for-byte unchanged');
  rmSync(dir, { recursive: true, force: true });
});

test('ROLLBACK: a journal without scoped payments still rolls back, a reconciled failure as plain failed', async () => {
  const store = new MemoryStore();
  const j = new OperationJournal({ store });
  await j.begin({ id: 'op-tool', tool: 'charge', args: {}, principal: alice });
  await store.set('operations:op:pay:old', { id: 'pay:old', tool: 'pay', principalId: alice.id, argsHash: 'h', status: 'reconciled', reconciledAs: 'failed', attempt: 1, upstreamIdempotent: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' });
  const result = await migrateOperations(store, { to: 'legacy', apply: true });
  assert.deepEqual(result.blocked, []);
  assert.equal(result.copied, 2);
  assert.equal((await store.get<OperationRecord>('operations:op-tool'))?.status, 'pending');
  assert.equal((await store.get<OperationRecord>('operations:pay:old'))?.status, 'failed', '2.0.1 would report any reconciled payment as already paid');
});

test('FENCE: a scoped payment reserves its 2.0.1 key before dispatch; the fence is never adopted, copied or overwritten', async () => {
  const store = new MemoryStore();
  const journal = new OperationJournal({ store });
  const sandbox = new SandboxMethod();
  const engine = new PaymentsEngine({ store, journal, host: { methods: [sandbox] } });
  assert.equal((await engine.pay(payInput(alice, 'order-1'))).result, 'paid');
  const fence = await store.get('operations:pay:order-1');
  assert.ok(isDowngradeFence(fence), 'the 2.0.1 key holds a fence');
  // 2.0.1 begin() compares tool, principal and argument hash: none match a real request.
  assert.equal((fence as OperationRecord).tool, DOWNGRADE_FENCE);
  assert.notEqual((fence as OperationRecord).principalId, alice.id);
  assert.equal(await journal.get('pay:order-1'), undefined, 'this version never reads a fence as a record');
  assert.equal((await migrateOperations(store, { to: 'op', apply: true })).copied, 0, 'the fence is never copied forward');
  // A value already in the slot (a real 2.0.1 record) is left alone.
  const legacy = { id: 'pay:order-2', tool: 'pay', principalId: 'someone-else', argsHash: 'h', status: 'succeeded', attempt: 1, upstreamIdempotent: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  await store.set('operations:pay:order-2', legacy);
  await journal.fenceLegacyId('pay:order-2');
  assert.deepEqual(await store.get('operations:pay:order-2'), legacy);
});

test('JOURNAL: concurrent forced retries after cancellation restart once', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: {}, principal: alice });
  await j.start('op-1');
  await j.cancel('op-1');
  const results = await Promise.allSettled([j.retry('op-1', { force: true }), j.retry('op-1', { force: true })]);
  assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value.allowed).length, 1);
  assert.equal((await j.get('op-1'))?.attempt, 2);
});

test('begin does not replace a completed operation when the original read was delayed', async () => {
  const store = new MemoryStore();
  const gateway = new OperationJournal({store});
  const input = {id:'interleaved', tool:'quote', principal:alice, args:{count:2}};
  const read = store.get.bind(store);
  let delayed = true;
  store.get = async <T>(key: string) => {
    const value = await read<T>(key);
    if (delayed && key === 'operations:op:interleaved') {
      delayed = false;
      await gateway.begin(input);
      await gateway.succeed(input.id);
    }
    return value;
  };
  const resumed = await gateway.begin(input);
  assert.equal(resumed.created, false);
  assert.equal(resumed.record.status, 'succeeded');
});

test('a missing SQLite migration source is an error and is never created', async () => {
  const { existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const path = join(tmpdir(), 'absent-' + crypto.randomUUID() + '.sqlite');
  for (const flags of [[], ['--apply']]) {
    const errors: string[] = [];
    assert.equal(await runOperationsMigrate(['--store', 'sqlite', '--to', 'op', '--file', path, ...flags],
      { err: l => errors.push(l) }), 1);
    assert.match(errors[0], /existing SQLite/);
    assert.equal(existsSync(path), false);
  }
});
