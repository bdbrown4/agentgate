/**
 * Regression: a crash between queue truncation and checkpoint reset must not
 * drop records. Compaction does writeFileSync(queue, '') then writeCheckpoint(0);
 * dying in between leaves an EMPTY queue with checkpoint N. On restart, flush
 * must not treat that stale checkpoint as delivery of the new records.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuditSink, type AuditRecord } from '../../../examples/production/audit-sink.ts';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'agentgate-audit-crash-'));
}

const event = (name: string) =>
  ({
    id: `evt-${name}`,
    ts: '2026-01-01T00:00:00.000Z',
    actor: { kind: 'user', id: 'u1' },
    action: 'tool_call',
    outcome: 'allowed',
  }) as never;

/** The synthetic event id carried inside the audit event. */
const eventId = (record: AuditRecord): string => (record.event as unknown as { id: string }).id;

test('a checkpoint larger than the queue (crash during compaction) does not drop records', async () => {
  const base = dir();
  const delivered: AuditRecord[] = [];
  const deliver = async (batch: AuditRecord[]) => {
    delivered.push(...batch);
  };

  // First sink: queue 3 records, deliver them, compact the queue.
  const first = createAuditSink({ dir: base, deliver });
  first.append(event('a'));
  first.append(event('b'));
  first.append(event('c'));
  await first.flush();
  assert.equal(delivered.length, 3);
  await first.close();

  // Emulate the crash window: compaction truncated the queue but the
  // checkpoint reset never ran, so the checkpoint still says 3.
  writeFileSync(join(base, 'audit-checkpoint'), '3', 'utf8');

  // Restart and queue two new records. They must still be delivered.
  const second = createAuditSink({ dir: base, deliver });
  second.append(event('d'));
  second.append(event('e'));
  await second.flush();
  assert.equal(delivered.length, 5);
  assert.deepEqual(
    delivered.slice(3).map((r) => r.event),
    [event('d'), event('e')],
  );
  assert.equal(second.backlog(), 0);
  await second.close();
});

test('a restart with a checkpoint does not skip records appended after the backlog drains', async () => {
  const base = dir();
  const delivered: string[] = [];
  let failAfter = 1;
  const first = createAuditSink({
    dir: base,
    batchSize: 1,
    deliver: async (batch) => {
      if (failAfter === 0) throw new Error('collector unavailable');
      failAfter -= 1;
      delivered.push(...batch.map((record) => eventId(record)));
    },
  });
  first.append(event('a'));
  first.append(event('b'));
  first.append(event('c'));
  await first.flush(); // delivers 'a', then the collector fails: checkpoint 1, b and c queued
  assert.deepEqual(delivered, ['evt-a']);

  // Restart: the checkpoint says 1, so 'a' is skipped and b, c are delivered.
  const second = createAuditSink({
    dir: base,
    deliver: async (batch) => {
      delivered.push(...batch.map((record) => eventId(record)));
    },
  });
  await second.flush();
  assert.deepEqual(delivered, ['evt-a', 'evt-b', 'evt-c']);
  // The drained backlog compacted the queue; later appends must not be
  // skipped by the old checkpoint.
  second.append(event('d'));
  await second.flush();
  assert.deepEqual(delivered, ['evt-a', 'evt-b', 'evt-c', 'evt-d']);
  assert.equal(second.backlog(), 0);
  await second.close();
});

/**
 * A stale checkpoint (compaction bumped the generation but the checkpoint
 * reset never ran) must be reconciled before new appends are accepted,
 * whatever the repopulated queue length is - smaller than, equal to or
 * larger than the stale count. A plain count would silently skip new
 * records whenever it happened to be <= the new queue length.
 */
for (const queued of [2, 3, 5]) {
  test(`a stale checkpoint does not skip a repopulated queue of ${queued} records`, async () => {
    const base = dir();
    const delivered: string[] = [];
    const deliver = async (batch: AuditRecord[]) => {
      delivered.push(...batch.map((record) => eventId(record)));
    };
    // Deliver 3 records and compact: the generation is now 1, checkpoint "1:0".
    const first = createAuditSink({ dir: base, deliver });
    for (const name of ['a', 'b', 'c']) first.append(event(name));
    await first.flush();
    assert.deepEqual(delivered, ['evt-a', 'evt-b', 'evt-c']);
    // Emulate the crash window: the checkpoint still carries the
    // pre-compaction generation and count.
    writeFileSync(join(base, 'audit-checkpoint'), '0:3', 'utf8');
    // Restart, then new records arrive before any flush.
    const second = createAuditSink({ dir: base, deliver });
    for (let index = 0; index < queued; index += 1) second.append(event(`n${index}`));
    await second.flush();
    assert.deepEqual(
      delivered.slice(3),
      Array.from({ length: queued }, (_, index) => `evt-n${index}`),
    );
    assert.equal(second.backlog(), 0);
    await second.close();
  });
}

test('a checkpoint from the current generation is honored exactly', async () => {
  const base = dir();
  const lines = [0, 1, 2, 3].map((index) =>
    JSON.stringify({ id: `r${index}`, ts: '', event: event(`e${index}`) }),
  );
  writeFileSync(join(base, 'audit-queue.ndjson'), `${lines.join('\n')}\n`, 'utf8');
  // Legacy plain count: generation 0 (no generation file exists).
  writeFileSync(join(base, 'audit-checkpoint'), '2', 'utf8');
  const delivered: string[] = [];
  const sink = createAuditSink({
    dir: base,
    deliver: async (batch) => {
      delivered.push(...batch.map((record) => record.id));
    },
  });
  await sink.flush();
  assert.deepEqual(delivered, ['r2', 'r3']);
  await sink.close();
});

test('appends that arrive during an awaited delivery are still delivered', async () => {
  const base = dir();
  const delivered: string[] = [];
  let appended = false;
  const sink = createAuditSink({
    dir: base,
    batchSize: 2,
    deliver: async (batch) => {
      delivered.push(...batch.map((record) => eventId(record)));
      if (!appended) {
        appended = true;
        // Traffic keeps flowing while the collector acknowledges a batch.
        sink.append(event('late'));
      }
    },
  });
  sink.append(event('one'));
  sink.append(event('two'));
  await sink.flush();
  assert.deepEqual(delivered, ['evt-one', 'evt-two', 'evt-late']);
  assert.equal(sink.backlog(), 0);
  await sink.close();
});

/**
 * Regression: flush() used to re-read and re-parse the ENTIRE queue for every
 * batch, so a backlog of N records cost O(N^2) parsing (400 batches x 20 000
 * lines here). Streaming consumption parses each record once; the bound is
 * generous for a loaded CI machine but far below the quadratic cost.
 */
test('a large backlog flushes in linear time', async () => {
  const base = dir();
  const total = 20_000;
  const seen: string[] = [];
  const sink = createAuditSink({
    dir: base,
    batchSize: 50,
    deliver: async (batch) => {
      for (const record of batch) seen.push(eventId(record));
    },
  });
  for (let index = 0; index < total; index += 1) sink.append(event(`e${index}`));
  const started = performance.now();
  await sink.flush();
  const elapsed = performance.now() - started;
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total); // each record exactly once
  assert.equal(seen[0], 'evt-e0'); // and in queue order
  assert.equal(seen[total - 1], `evt-e${total - 1}`);
  assert.equal(sink.backlog(), 0);
  assert.ok(elapsed < 10_000, `flushing ${total} records took ${elapsed.toFixed(0)} ms`);
  await sink.close();
});

/**
 * fsyncPerAppend:false trades power-loss durability for speed: appends are
 * still written before returning and survive a process crash, and delivery,
 * checkpoints and compaction are unaffected. The durability difference itself
 * (page cache vs stable storage) cannot be tested without pulling the plug;
 * what is tested is that the option changes nothing about correctness.
 */
test('fsyncPerAppend:false still delivers every record exactly once', async () => {
  const base = dir();
  const seen: string[] = [];
  const sink = createAuditSink({
    dir: base,
    batchSize: 10,
    fsyncPerAppend: false,
    deliver: async (batch) => {
      for (const record of batch) seen.push(eventId(record));
    },
  });
  for (let index = 0; index < 25; index += 1) sink.append(event(`slow${index}`));
  await sink.flush();
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  assert.equal(sink.backlog(), 0);
  await sink.close();
});
