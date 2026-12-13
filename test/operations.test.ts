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
