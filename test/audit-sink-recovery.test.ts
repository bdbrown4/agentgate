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
import { createAuditSink, type AuditRecord } from '../examples/production/audit-sink.ts';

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
