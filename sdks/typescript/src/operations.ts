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
  /**
   * A success reported AFTER the operation was cancelled. The effect did
   * happen upstream, so the record says so instead of pretending the
   * cancellation held.
   */
  lateOutcome?: boolean;
  /**
   * The terminal-ish status a forced retry restarted from ('cancelled' or
   * 'unknown'). Kept for the audit trail: the earlier attempt may already
   * have taken effect upstream.
   */
  restartedFrom?: OperationStatus;
  /** Identifies the winner of a start CAS, even if its reply is lost. */
  claimToken?: string;
  /** A cancellation after dispatch can still have an unknown provider outcome. */
  cancelledFrom?: 'running';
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

/**
 * A caller tried to read, cancel or retry an operation owned by someone else.
 * Reads answer `undefined` instead (no existence leak); mutations throw this.
 */
export class OperationOwnershipError extends Error {
  constructor(id: string) {
    super(`Operation ${id} belongs to another principal`);
    this.name = 'OperationOwnershipError';
  }
}

/**
 * The marker a newer journal leaves in the 2.0.1 key of an id that 2.0.1
 * must not create again (see `fenceLegacyId`). Its tool, principal and
 * argument hash match no real request, so 2.0.1's begin() answers a conflict.
 */
export const DOWNGRADE_FENCE = 'agentgate:downgrade-fence';

/** True for the value `fenceLegacyId` writes; never a real operation record. */
export function isDowngradeFence(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && (value as { tool?: unknown }).tool === DOWNGRADE_FENCE;
}

export interface OperationJournalOptions {
  store: StateStore;
  prefix?: string;
  now?: () => number;
  /**
   * The scope that grants the trusted administrative capability: a caller
   * with it may read, cancel or retry any operation. Ownership (the record's
   * principalId) is the normal rule; administration is a separate, explicit
   * capability, never implied by an empty principal id.
   */
  adminScope?: string;
}

// Internal to the payments engine. Only the worker holding the exact
// running snapshot can unwind a claim, and only before provider dispatch.
export const interruptPayment = Symbol('interruptPayment');

export class OperationJournal {
  private readonly store: StateStore;
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly adminScope: string;

  constructor(options: OperationJournalOptions) {
    this.store = options.store;
    this.prefix = options.prefix ?? 'operations:';
    this.now = options.now ?? Date.now;
    this.adminScope = options.adminScope ?? 'operations:admin';
  }

  /**
   * Records live under `op:` and creation locks under `lock:` - disjoint
   * namespaces, so an operation whose id starts with `lock:` can never be
   * mistaken for a lock (2.0.1 shared one namespace for both).
   */
  private key(id: string): string {
    return `${this.prefix}op:${id}`;
  }

  /** Where 2.0.1 stored the record: the bare prefix plus the id. */
  private legacyKey(id: string): string {
    return `${this.prefix}${id}`;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Read a record, copying a 2.0.1 record forward on first sight. The old
   * key is copied, never deleted, and the copy is idempotent. It is a
   * first-read convenience, not a migration: later transitions never reach
   * the old key, so mixed-version operation is unsupported (see
   * operations-migrate.ts).
   */
  private async read(id: string): Promise<OperationRecord | undefined> {
    const current = await this.store.get<OperationRecord>(this.key(id));
    if (current) return current;
    const legacy = await this.store.get<OperationRecord>(this.legacyKey(id));
    // Shape check: a 2.0.1 lock (a number) or an unrelated value under the
    // colliding key must never be adopted as a record.
    if (!legacy || typeof legacy !== 'object' || legacy.id !== id || typeof legacy.status !== 'string') return undefined;
    if (this.store.add) {
      if (await this.store.add(this.key(id), legacy)) return legacy;
      return this.store.get<OperationRecord>(this.key(id));
    }
    await this.store.set(this.key(id), legacy);
    return legacy;
  }

  /**
   * Reserve the 2.0.1 key of `legacyId` so a rolled-back 2.0.1 process can
   * never create that operation again. 2.0.1 reads `operations:<id>` and
   * knows nothing of the `op:` namespace, so without this a downgrade sees
   * no record for work this version already did and would do it twice. The
   * fence makes 2.0.1's begin() throw OperationConflictError instead.
   *
   * A value already in the slot is left alone: a real 2.0.1 record of
   * another owner refuses this caller on 2.0.1 just the same. This version
   * never adopts a fence as a record (its id is not the operation id) and
   * the migration tool never copies one.
   */
  async fenceLegacyId(legacyId: string): Promise<void> {
    const key = this.legacyKey(legacyId);
    const existing = await this.store.get<unknown>(key);
    if (existing && typeof existing === 'object') return;
    const at = this.stamp();
    await this.store.set(key, {
      id: DOWNGRADE_FENCE,
      tool: DOWNGRADE_FENCE,
      principalId: DOWNGRADE_FENCE,
      argsHash: DOWNGRADE_FENCE,
      status: 'failed',
      attempt: 0,
      upstreamIdempotent: false,
      createdAt: at,
      updatedAt: at,
      error: 'Reserved by a newer AgentGate: this operation exists in a form 2.0.1 cannot read. Do not run it again on 2.0.1.',
    });
  }

  private mayAct(record: OperationRecord, caller: Principal): boolean {
    return record.principalId === caller.id || caller.scopes.includes(this.adminScope);
  }

  /** No caller = a trusted internal path; a caller is enforced. */
  private async assertOwned(id: string, caller?: Principal): Promise<void> {
    if (!caller) return;
    const record = await this.read(id);
    if (!record) throw new Error(`Unknown operation ${id}`);
    if (!this.mayAct(record, caller)) throw new OperationOwnershipError(id);
  }

  async get(id: string, caller?: Principal): Promise<OperationRecord | undefined> {
    const record = await this.read(id);
    if (!record) return undefined;
    if (caller && !this.mayAct(record, caller)) return undefined;
    return record;
  }

  /**
   * Status lookup by id. Unknown ids resolve to undefined - a retried request
   * arriving after the record expired is distinguishable from a live one.
   * Pass the authenticated caller to enforce ownership.
   */
  async status(id: string, caller?: Principal): Promise<OperationStatus | undefined> {
    const record = await this.get(id, caller);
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
      // Claim the record itself. A reader may have paused long enough for
      // another worker to begin, finish and release its creation lock.
      if (this.store.add) {
        if (await this.store.add(this.key(id), record)) return { record, created: true };
        continue;
      }
      // Backwards compatibility for custom stores with only atomic incr.
      const lockKey = `${this.prefix}lock:${id}`;
      const won = (await this.store.incr(lockKey, 10)) === 1;
      if (won) {
        try {
          if (await this.read(id)) continue;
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
      const interrupted = to === 'unknown' && current.status === 'cancelled' && current.cancelledFrom === 'running';
      if (!from.includes(current.status) && !interrupted) throw new OperationTransitionError(id, current.status, to);
      const next: OperationRecord = { ...current, ...patch, status: to, updatedAt: this.stamp() };
      if (to === 'running') next.claimToken = randomUUID();
      else delete next.claimToken;
      if (to === 'cancelled' && current.status === 'running') next.cancelledFrom = 'running';
      else delete next.cancelledFrom;
      if (to === 'succeeded' && current.status === 'cancelled') next.lateOutcome = true;
      try {
        const wrote = this.store.compareAndSet
          ? await this.store.compareAndSet(this.key(id), current, next)
          : await this.writeWhenSame(current, next);
        if (wrote) return next;
      } catch (error) {
        if (next.claimToken && (await this.get(id))?.claimToken === next.claimToken) return next;
        throw error;
      }
      if (next.claimToken && (await this.get(id))?.claimToken === next.claimToken) return next;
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

  async [interruptPayment](claim: OperationRecord, dispatched: boolean): Promise<boolean> {
    const interrupted = dispatched && claim.status === 'cancelled' && claim.cancelledFrom === 'running';
    if (claim.status !== 'running' && !interrupted) return false;
    const next: OperationRecord = { ...claim, status: dispatched ? 'unknown' : 'pending', updatedAt: this.stamp() };
    delete next.claimToken;
    delete next.cancelledFrom;
    if (dispatched) next.error = 'Interrupted while recording the provider outcome';
    // Preserve the attempt and reservation ID. A decision, cancellation or
    // later retry makes this snapshot stale and must never be overwritten.
    return this.store.compareAndSet
      ? this.store.compareAndSet(this.key(claim.id), claim, next)
      : this.writeWhenSame(claim, next);
  }

  /**
   * Record a success. Accepted from 'cancelled' too: if the effect completed
   * after the cancellation, the outcome is preserved (flagged `lateOutcome`)
   * instead of being erased by the earlier cancel.
   */
  async succeed(id: string, resultRef?: string): Promise<OperationRecord> {
    return this.transition(id, ['running', 'pending', 'cancelled'], 'succeeded', {
      ...(resultRef ? { resultRef } : {}),
    });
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
   *
   * Pass the authenticated caller to enforce ownership; a caller holding the
   * admin scope may cancel any operation.
   */
  async cancel(id: string, caller?: Principal): Promise<OperationRecord> {
    await this.assertOwned(id, caller);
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
   *   - cancelled  -> only with force, and the record keeps `restartedFrom`
   * When allowed, the attempt counter is bumped atomically and the operation
   * returns to 'pending'.
   *
   * A forced restart of a 'cancelled' or 'unknown' operation is never silent:
   * the record retains the status it restarted from and the reason says the
   * earlier attempt may already have taken effect upstream. Pass the
   * authenticated caller to enforce ownership.
   */
  async retry(id: string, options: { force?: boolean; caller?: Principal } = {}): Promise<RetryOutcome> {
    await this.assertOwned(id, options.caller);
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
    const restartedFrom = record.status === 'cancelled' || record.status === 'unknown' ? record.status : undefined;
    const next = await this.transition(id, [record.status], 'pending', {
      attempt: record.attempt + 1,
      ...(restartedFrom ? { restartedFrom } : {}),
    });
    return {
      allowed: true,
      record: next,
      reason: restartedFrom
        ? `attempt ${next.attempt}; restarted after ${restartedFrom} - the earlier attempt may already have taken effect upstream`
        : `attempt ${next.attempt}`,
    };
  }
}
