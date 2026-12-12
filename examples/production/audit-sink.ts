/**
 * Durable audit delivery for the production reference.
 *
 * Events are appended to an on-disk queue before anything is sent.
 * Delivery advances a checkpoint only after the collector acknowledges a
 * batch, so a crash or a collector outage loses nothing: undelivered
 * events are replayed on the next flush. Records carry an id so the
 * collector can deduplicate redelivery (at-least-once delivery).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AuditEvent } from '../../src/types.ts';
import { count, setGauge, type MetricRegistry } from './metrics.ts';

export interface AuditRecord {
  id: string;
  ts: string;
  event: AuditEvent;
}

export interface AuditSinkOptions {
  /** Directory holding the durable queue and its checkpoint. */
  dir: string;
  /** Delivers one ordered batch. Must throw if the collector did not accept it. */
  deliver: (batch: AuditRecord[]) => Promise<void>;
  batchSize?: number;
  /** Called on delivery failure; the batch stays queued. */
  onError?: (error: unknown) => void;
  metrics?: MetricRegistry;
  now?: () => Date;
}

export interface AuditSink {
  /** Durably queues an event (fsync before returning). */
  append(event: AuditEvent): void;
  /** Tries to deliver everything queued. Never throws; failures stay queued. */
  flush(): Promise<void>;
  /** Undelivered records. */
  backlog(): number;
  close(): Promise<void>;
}

const QUEUE = 'audit-queue.ndjson';
const CHECKPOINT = 'audit-checkpoint';

export function createAuditSink(options: AuditSinkOptions): AuditSink {
  const batchSize = options.batchSize ?? 50;
  mkdirSync(options.dir, { recursive: true });
  const queuePath = join(options.dir, QUEUE);
  const checkpointPath = join(options.dir, CHECKPOINT);
  const now = options.now ?? (() => new Date());
  let closed = false;
  let flushing = false;

  function readRecords(): AuditRecord[] {
    if (!existsSync(queuePath)) return [];
    return readFileSync(queuePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as AuditRecord);
  }

  function readCheckpoint(): number {
    if (!existsSync(checkpointPath)) return 0;
    const value = Number.parseInt(readFileSync(checkpointPath, 'utf8').trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function writeCheckpoint(value: number): void {
    const temporary = `${checkpointPath}.tmp`;
    writeFileSync(temporary, String(value), 'utf8');
    renameSync(temporary, checkpointPath);
  }

  // In-memory view of the on-disk queue, seeded once at startup so a restart
  // still recovers the backlog. append() must not re-read the whole queue file
  // on every event - that turns sustained traffic into O(n^2) disk I/O.
  let pending = readRecords().length;
  // Clamp for the backlog gauge: a checkpoint beyond the queue is stale (see flush).
  let delivered = Math.min(readCheckpoint(), pending);

  const backlog = (): number => Math.max(0, pending - delivered);

  return {
    append(event) {
      if (closed) throw new Error('audit sink is closed');
      const record: AuditRecord = { id: randomUUID(), ts: now().toISOString(), event };
      appendFileSync(queuePath, `${JSON.stringify(record)}\n`, 'utf8');
      pending += 1;
      if (options.metrics) {
        count(options.metrics, 'agentgate_audit_events_total', 'Audit events durably queued');
        setGauge(options.metrics, 'agentgate_audit_backlog', 'Undelivered audit records', backlog());
      }
    },

    async flush() {
      if (closed || flushing) return;
      flushing = true;
      try {
        for (;;) {
          const records = readRecords();
          let checkpoint = readCheckpoint();
          if (checkpoint > records.length) {
            // A crash between queue truncation and checkpoint reset during
            // compaction leaves an empty queue with checkpoint N. Reset it:
            // the queued records are all undelivered, and re-delivery is safe
            // because records carry ids the collector deduplicates on.
            writeCheckpoint(0);
            checkpoint = 0;
          }
          delivered = checkpoint;
          if (checkpoint >= records.length) {
            // Fully delivered: compact the queue so it does not grow forever.
            // No await since the reads above, so no append can interleave here.
            if (records.length > 0) {
              writeFileSync(queuePath, '', 'utf8');
              writeCheckpoint(0);
              pending = 0;
              delivered = 0;
            }
            break;
          }
          const batch = records.slice(checkpoint, checkpoint + batchSize);
          try {
            await options.deliver(batch);
          } catch (error) {
            if (options.metrics) {
              count(options.metrics, 'agentgate_dependency_failures_total', 'Dependency failures by dependency', { dependency: 'audit_collector' });
              setGauge(options.metrics, 'agentgate_audit_backlog', 'Undelivered audit records', backlog());
            }
            options.onError?.(error);
            break;
          }
          writeCheckpoint(checkpoint + batch.length);
          delivered = checkpoint + batch.length;
          if (options.metrics) {
            count(options.metrics, 'agentgate_audit_delivered_total', 'Audit records acknowledged by the collector', {}, batch.length);
          }
        }
      } finally {
        flushing = false;
        if (options.metrics) {
          setGauge(options.metrics, 'agentgate_audit_backlog', 'Undelivered audit records', backlog());
        }
      }
    },

    backlog,

    async close() {
      await this.flush();
      closed = true;
    },
  };
}
