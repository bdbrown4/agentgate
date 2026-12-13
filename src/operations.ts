// ── Operation journal ────────────────────────────────────────────────
//
// A durable record of one unit of work that may be retried: a stable
// operation id, a status you can look up, idempotent begin(), cancellation,
// and reconciliation of an uncertain outcome (a disconnect after the
// upstream may have committed).
//
// The rules, enforced here and not by convention:
//   - begin() with the same id returns the same operation; the same id with
//     different tool, arguments or principal is a conflict, never a silent
//     second operation.
//   - Every transition is compare-and-set: two concurrent callers (a double
//     approval, a double retry) cannot both move the operation.
//   - An operation is only retried automatically while the upstream is
//     idempotent (it reuses the same idempotency key). Without upstream
//     idempotency an 'unknown' outcome must be reconciled first - a blind
//     retry could double-charge.
//   - A cancelled or succeeded operation never restarts without force.
import { randomUUID } from 'node:crypto';
import { hashArguments } from './approval.ts';
import type { StateStore } from './state.ts';
import type { Principal } from './types.ts';

export type OperationStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled' | 'reconciled';

export interface OperationRecord {
  id: string;
  tool: string;
  principalId: string;
  /** Stable hash of the validated arguments - the retry must send the same ones. */
  argsHash: string;
  status: OperationStatus;
  attempt: number;
  /** Whether the upstream dedupes a repeated request under the same id. */
  upstreamIdempotent: boolean;
  createdAt: string;
  updatedAt: string;
  /** Where the result (or upstream receipt) was recorded. */
  resultRef?: string;
  error?: string;
  /** What reconciliation concluded for an 'unknown' outcome. */
  reconciledAs?: 'succeeded' | 'failed';
}

export interface BeginOperationInput {
  id?: string;
  tool: string;
  args: unknown;
  principal: Principal;
  upstreamIdempotent?: boolean;
}

export interface RetryOutcome {
  allowed: boolean;
  record: OperationRecord;
  reason: string;
}

export class OperationConflictError extends Error {
  constructor(id: string) {
    super(`Operation ${id} already exists with different tool, arguments or principal`);
    this.name = 'OperationConflictError';
  }
}

export class OperationTransitionError extends Error {
  constructor(id: string, from: OperationStatus, to: OperationStatus) {
    super(`Operation ${id} cannot go from ${from} to ${to}`);
    this.name = 'OperationTransitionError';
  }
}

export interface OperationJournalOptions {
  store: StateStore;
  prefix?: string;
  now?: () => number;
}

export class OperationJournal {
  private readonly store: StateStore;
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(options: OperationJournalOptions) {
    this.store = options.store;
    this.prefix = options.prefix ?? 'operations:';
    this.now = options.now ?? Date.now;
  }

  private key(id: string): string {
    return `${this.prefix}${id}`;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  async get(id: string): Promise<OperationRecord | undefined> {
    return this.store.get<OperationRecord>(this.key(id));
  }

  /**
   * Status lookup by id. Unknown ids resolve to undefined - a retried request
   * arriving after the record expired is distinguishable from a live one.
   */
  async status(id: string): Promise<OperationStatus | undefined> {
    const record = await this.get(id);
    return record?.status;
  }

  /**
   * Create or return the operation for this id. Safe to call twice (a retry,
   * a reconnect): the second call returns the existing record. The same id
   * with different tool, arguments or principal throws OperationConflictError.
   */
  async begin(input: BeginOperationInput): Promise<{ record: OperationRecord; created: boolean }> {
    const id = input.id ?? randomUUID();
    const argsHash = hashArguments(input.args);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = await this.get(id);
      if (existing) {
        if (existing.tool !== input.tool || existing.argsHash !== argsHash || existing.principalId !== input.principal.id) {
          throw new OperationConflictError(id);
        }
        return { record: existing, created: false };
      }
      const at = this.stamp();
      const record: OperationRecord = {
        id,
        tool: input.tool,
        principalId: input.principal.id,
        argsHash,
        status: 'pending',
        attempt: 1,
        upstreamIdempotent: input.upstreamIdempotent ?? false,
        createdAt: at,
        updatedAt: at,
      };
      // compareAndSet cannot create a missing key on every store, so creation
      // is guarded by an atomic incr: exactly one caller sees 1.
      const lockKey = `${this.prefix}lock:${id}`;
      const won = (await this.store.incr(lockKey, 10)) === 1;
      if (won) {
        try {
          await this.store.set(this.key(id), record);
          return { record, created: true };
        } finally {
          // Release the creation lock at once: it only guards the insert, and
          // a lingering lock would block a retry after a crash.
          await this.store.delete(lockKey).catch(() => {});
        }
      }
      // Someone else is creating it: brief wait, then re-read.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new OperationConflictError(id);
  }

  private async transition(
    id: string,
    from: OperationStatus[],
    to: OperationStatus,
    patch: Partial<OperationRecord> = {},
  ): Promise<OperationRecord> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.get(id);
      if (!current) throw new Error(`Unknown operation ${id}`);
      if (!from.includes(current.status)) throw new OperationTransitionError(id, current.status, to);
      const next: OperationRecord = { ...current, ...patch, status: to, updatedAt: this.stamp() };
      const wrote = this.store.compareAndSet
        ? await this.store.compareAndSet(this.key(id), current, next)
        : await this.writeWhenSame(current, next);
      if (wrote) return next;
      // A concurrent writer changed it: re-read and re-check.
    }
    throw new Error(`Operation ${id} kept changing under us; try again`);
  }

  private async writeWhenSame(expected: OperationRecord, next: OperationRecord): Promise<boolean> {
    const current = await this.store.get<OperationRecord>(this.key(expected.id));
    if (JSON.stringify(current) !== JSON.stringify(expected)) return false;
    await this.store.set(this.key(next.id), next);
    return true;
  }

  /** pending -> running. Only one caller can win this. */
  async start(id: string): Promise<OperationRecord> {
    return this.transition(id, ['pending'], 'running');
  }

  async succeed(id: string, resultRef?: string): Promise<OperationRecord> {
    return this.transition(id, ['running', 'pending'], 'succeeded', resultRef ? { resultRef } : {});
  }

  async fail(id: string, error: string): Promise<OperationRecord> {
    return this.transition(id, ['running', 'pending'], 'failed', { error });
  }

  /**
   * The upstream may or may not have committed (a disconnect, a timeout, a
   * crash mid-call). Records the uncertainty instead of guessing.
   */
  async markUnknown(id: string, detail?: string): Promise<OperationRecord> {
    return this.transition(id, ['running', 'pending'], 'unknown', detail ? { error: detail } : {});
  }

  /**
   * Cancel while it has not reached a terminal state.
   *
   * An 'unknown' outcome is NOT cancellable: the upstream may have committed
   * (a late success), and cancel() would erase the only record of it. It must
   * be reconciled against the provider first.
   */
  async cancel(id: string): Promise<OperationRecord> {
    return this.transition(id, ['pending', 'running'], 'cancelled');
  }

  /**
   * Resolve an 'unknown' outcome after checking the upstream (its receipt, a
   * status API, or a human). Never invents a result.
   */
  async reconcile(id: string, outcome: { status: 'succeeded' | 'failed'; resultRef?: string; note?: string }): Promise<OperationRecord> {
    return this.transition(id, ['unknown'], 'reconciled', {
      reconciledAs: outcome.status,
      ...(outcome.resultRef ? { resultRef: outcome.resultRef } : {}),
      ...(outcome.note ? { error: outcome.note } : {}),
    });
  }

  /**
   * Decide whether this operation may be attempted again:
   *   - in flight  -> no (it is being worked on)
   *   - succeeded  -> no-op (return the success)
   *   - unknown    -> only when the upstream is idempotent, or after reconcile
   *   - cancelled  -> only with force
   *   - failed     -> yes (a new attempt)
   * When allowed, the attempt counter is bumped atomically and the operation
   * returns to 'pending'.
   */
  async retry(id: string, options: { force?: boolean } = {}): Promise<RetryOutcome> {
    const record = await this.get(id);
    if (!record) throw new Error(`Unknown operation ${id}`);
    if (record.status === 'pending' || record.status === 'running') {
      return { allowed: false, record, reason: 'already in flight' };
    }
    if (record.status === 'succeeded') {
      return { allowed: false, record, reason: 'already succeeded' };
    }
    if (record.status === 'unknown' && !record.upstreamIdempotent && !options.force) {
      return { allowed: false, record, reason: 'outcome unknown; reconcile before retrying (or force if you accept the risk)' };
    }
    if (record.status === 'cancelled' && !options.force) {
      return { allowed: false, record, reason: 'cancelled; use force to restart it' };
    }
    if (record.status === 'reconciled' && record.reconciledAs === 'succeeded') {
      return { allowed: false, record, reason: 'reconciled as succeeded' };
    }
    const next = await this.transition(id, [record.status], 'pending', { attempt: record.attempt + 1 });
    return { allowed: true, record: next, reason: `attempt ${next.attempt}` };
  }
}
