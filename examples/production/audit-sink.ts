/**
 * Durable audit delivery for the production reference.
 *
 * Events are appended to an on-disk queue before anything is sent.
 * Delivery advances a checkpoint only after the collector acknowledges a
 * batch, so a crash or a collector outage loses nothing: undelivered
 * events are replayed on the next flush. Records carry an id so the
 * collector can deduplicate redelivery (at-least-once delivery).
 */
import { closeSync, existsSync, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { AuditEvent } from '../../sdks/typescript/src/types.ts';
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
  /**
   * fsync the queue after every append. Default true.
   *
   * true  - an append that returned survives power loss (fsync before returning).
   * false - an append that returned survives a process crash (the bytes are in
   *         the OS page cache) but a power loss can lose the last appends; the
   *         checkpoint and generation files are still written durably. Use it
   *         only when the host explicitly accepts that trade.
   */
  fsyncPerAppend?: boolean;
  /** Called on delivery failure; the batch stays queued. */
  onError?: (error: unknown) => void;
  metrics?: MetricRegistry;
  now?: () => Date;
}

export interface AuditSink {
  /**
   * Durably queues an event. With fsyncPerAppend (the default) the event is on
   * stable storage before this returns, so it survives both a process crash and
   * power loss; without it, it survives a process crash only.
   */
  append(event: AuditEvent): void;
  /** Tries to deliver everything queued. Never throws; failures stay queued. */
  flush(): Promise<void>;
  /** Undelivered records. */
  backlog(): number;
  close(): Promise<void>;
}

const QUEUE = 'audit-queue.ndjson';
const CHECKPOINT = 'audit-checkpoint';
const GENERATION = 'audit-generation';
/** Bytes of the queue read per chunk while streaming. */
const READ_CHUNK = 64 * 1024;

/** fsync a directory so a rename inside it is durable. Not possible on Windows (NTFS journals metadata). */
function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Replace a file atomically: write a temp file, optionally fsync it, rename over the target. */
function replaceFile(path: string, content: string, durable: boolean): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, content, 'utf8');
  if (durable) {
    const fd = openSync(temporary, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  renameSync(temporary, path);
  if (durable) fsyncDirectory(dirname(path));
}

export function createAuditSink(options: AuditSinkOptions): AuditSink {
  const batchSize = options.batchSize ?? 50;
  const fsyncPerAppend = options.fsyncPerAppend ?? true;
  mkdirSync(options.dir, { recursive: true });
  const queuePath = join(options.dir, QUEUE);
  const checkpointPath = join(options.dir, CHECKPOINT);
  const generationPath = join(options.dir, GENERATION);
  const now = options.now ?? (() => new Date());
  let closed = false;
  let flushing = false;

  /**
   * The checkpoint is bound to a queue generation. Truncation bumps the
   * generation first, so a checkpoint left from before a truncation can
   * never be mistaken for delivery counts in the new queue - not even when
   * its count happens to be smaller than the repopulated queue length.
   */
  function readCheckpoint(): { generation: number; count: number } {
    if (!existsSync(checkpointPath)) return { generation: 0, count: 0 };
    const [head, tail] = readFileSync(checkpointPath, 'utf8').trim().split(':');
    const generation = tail === undefined ? 0 : Number.parseInt(head, 10); // legacy plain count
    const count = Number.parseInt(tail === undefined ? head : tail, 10);
    if (!Number.isFinite(generation) || !Number.isFinite(count) || count < 0) return { generation: 0, count: 0 };
    return { generation: Math.max(0, generation), count };
  }

  function writeCheckpoint(count: number): void {
    replaceFile(checkpointPath, `${generation}:${count}`, true);
  }

  function readGeneration(): number {
    if (!existsSync(generationPath)) return 0;
    const value = Number.parseInt(readFileSync(generationPath, 'utf8').trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  function writeGeneration(value: number): void {
    replaceFile(generationPath, String(value), true);
  }

  // Streaming view of the append-only queue. `buffer` holds parsed records
  // from absolute queue index `bufferStart`; `cursor` is the next undelivered
  // one, so the checkpoint is bufferStart + cursor. Only one chunk of the
  // file is in memory at a time, so flush is linear in the backlog instead of
  // re-reading and reparsing the whole queue for every batch.
  let readOffset = 0; // bytes of the queue parsed into records so far
  let partial = ''; // trailing bytes of an incomplete line (append in progress or torn write)
  let decoder = new StringDecoder('utf8'); // carries multi-byte characters split across chunks
  let buffer: AuditRecord[] = [];
  let cursor = 0;
  let bufferStart = 0;
  let backlogCount = 0;
  let deliveredTarget = 0; // checkpoint to skip on the first flush after a restart
  let generation = 0; // queue generation the checkpoint is bound to
  let seeded = false;

  /** Reads one or more chunks; returns false at end of file with no full line. */
  function readMore(): boolean {
    for (;;) {
      if (!existsSync(queuePath)) return false;
      let chunk: Buffer;
      const fd = openSync(queuePath, 'r');
      try {
        const size = fstatSync(fd).size;
        if (readOffset >= size) return false;
        const length = Math.min(READ_CHUNK, size - readOffset);
        chunk = Buffer.alloc(length);
        readSync(fd, chunk, 0, length, readOffset);
        readOffset += length;
      } finally {
        closeSync(fd);
      }
      const text = partial + decoder.write(chunk);
      const lines = text.split('\n');
      partial = lines.pop() ?? '';
      let added = 0;
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        buffer.push(JSON.parse(line) as AuditRecord);
        added += 1;
      }
      if (added > 0) return true;
      // A chunk with no complete line (a very long line, or a torn write at
      // the end): keep reading rather than treating it as end of queue.
    }
  }

  /**
   * One pass to learn the queue length and validate the checkpoint. A
   * checkpoint beyond the queue is the crash window between truncation and
   * reset (see compact): the queued records are all undelivered, and
   * re-delivery is safe because records carry ids the collector
   * deduplicates on.
   */
  function seed(): void {
    if (seeded) return;
    seeded = true;
    if (!existsSync(queuePath)) {
      backlogCount = 0;
      return;
    }
    let total = 0;
    const fd = openSync(queuePath, 'r');
    try {
      const size = fstatSync(fd).size;
      let offset = 0;
      const counting = new StringDecoder('utf8');
      let tail = '';
      while (offset < size) {
        const length = Math.min(READ_CHUNK, size - offset);
        const chunk = Buffer.alloc(length);
        readSync(fd, chunk, 0, length, offset);
        offset += length;
        const lines = (tail + counting.write(chunk)).split('\n');
        tail = lines.pop() ?? '';
        for (const line of lines) if (line.trim().length > 0) total += 1;
      }
    } finally {
      closeSync(fd);
    }
    generation = readGeneration();
    const checkpoint = readCheckpoint();
    // A checkpoint from another generation describes records that were
    // truncated away: it must not skip any of the current queue's records.
    let count = checkpoint.generation === generation ? checkpoint.count : 0;
    if (count > total) count = 0;
    if (count !== checkpoint.count || checkpoint.generation !== generation) writeCheckpoint(0);
    deliveredTarget = count;
    backlogCount = total - count;
  }

  /** Discards records the checkpoint says were already delivered (once). */
  function skipDelivered(): void {
    const target = deliveredTarget;
    deliveredTarget = 0;
    while (bufferStart + cursor < target) {
      if (cursor >= buffer.length) {
        bufferStart += buffer.length;
        buffer = [];
        cursor = 0;
        if (!readMore()) return; // unreachable: seed validated the checkpoint
      }
      cursor = Math.min(buffer.length, cursor + (target - (bufferStart + cursor)));
    }
  }

  /**
   * Everything read has been delivered: truncate the queue. Called only
   * when readMore() just reported end of file, with no await in between,
   * so no append can interleave and no record is lost.
   */
  function compact(): void {
    const checkpoint = readCheckpoint();
    if (readOffset === 0 && checkpoint.generation === generation && checkpoint.count === 0) return;
    // Bump the generation durably BEFORE truncating: a crash in between
    // leaves a checkpoint whose generation no longer matches the queue, so
    // recovery re-delivers instead of skipping (at-least-once; ids dedupe).
    const next = generation + 1;
    writeGeneration(next);
    generation = next;
    if (readOffset > 0 && existsSync(queuePath)) writeFileSync(queuePath, '', 'utf8');
    writeCheckpoint(0);
    readOffset = 0;
    partial = '';
    decoder = new StringDecoder('utf8');
    buffer = [];
    cursor = 0;
    bufferStart = 0;
    deliveredTarget = 0;
  }

  const backlog = (): number => Math.max(0, backlogCount);

  // Reconcile the checkpoint with the queue before accepting appends, so a
  // stale checkpoint can never skip records appended after a restart.
  seed();

  return {
    append(event) {
      if (closed) throw new Error('audit sink is closed');
      const record: AuditRecord = { id: randomUUID(), ts: now().toISOString(), event };
      const fd = openSync(queuePath, 'a');
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
        // fsync before returning: the event is on stable storage, not just in
        // the page cache, so it survives a process crash AND power loss.
        if (fsyncPerAppend) fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      backlogCount += 1;
      if (options.metrics) {
        count(options.metrics, 'agentgate_audit_events_total', 'Audit events durably queued');
        setGauge(options.metrics, 'agentgate_audit_backlog', 'Undelivered audit records', backlog());
      }
    },

    async flush() {
      if (closed || flushing) return;
      flushing = true;
      try {
        seed();
        skipDelivered();
        for (;;) {
          if (cursor >= buffer.length) {
            bufferStart += buffer.length;
            buffer = [];
            cursor = 0;
            if (!readMore()) {
              compact();
              break;
            }
          }
          const batch = buffer.slice(cursor, cursor + batchSize);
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
          cursor += batch.length;
          backlogCount -= batch.length;
          writeCheckpoint(bufferStart + cursor);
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
