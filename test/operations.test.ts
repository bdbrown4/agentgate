// Tests for the operation journal: idempotent begin, single-winner transitions,
// uncertain outcomes, reconciliation, cancellation and retry rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OperationJournal, OperationConflictError, OperationTransitionError } from '../src/operations.ts';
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

test('JOURNAL: a 2.0.1 record at the bare prefix is read, migrated forward and survives a restart', async () => {
  const store = new MemoryStore();
  const legacy = {
    id: 'op-old',
    tool: 'charge',
    principalId: alice.id,
    argsHash: 'hash:1',
    status: 'succeeded' as const,
    attempt: 1,
    upstreamIdempotent: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    resultRef: 'receipt:9',
  };
  await store.set('operations:op-old', legacy); // exactly where 2.0.1 wrote it
  const first = new OperationJournal({ store });
  assert.equal((await first.get('op-old'))?.status, 'succeeded');
  assert.deepEqual(await store.get('operations:op:op-old'), legacy, 'copied forward to the op: namespace');
  assert.ok(await store.get('operations:op-old'), 'the 2.0.1 key is kept so a mixed-version fleet keeps working');
  const restarted = new OperationJournal({ store }); // a restart is just a new instance over the same store
  assert.equal((await restarted.get('op-old'))?.resultRef, 'receipt:9');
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

test('JOURNAL: concurrent forced retries after cancellation restart once', async () => {
  const j = journal();
  await j.begin({ id: 'op-1', tool: 'charge', args: {}, principal: alice });
  await j.start('op-1');
  await j.cancel('op-1');
  const results = await Promise.allSettled([j.retry('op-1', { force: true }), j.retry('op-1', { force: true })]);
  assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value.allowed).length, 1);
  assert.equal((await j.get('op-1'))?.attempt, 2);
});
