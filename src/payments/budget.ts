// ── Payments: spend budget with atomic reservations (P0) ────────────
//
// A count-based tool limit is not a money budget. This tracks a shared cap
// in minor units per currency, per operation and per time window, and
// reserves money atomically BEFORE dispatch so a concurrent pair can never
// overspend the cap.
//
// Lifecycle of one reservation:
//   reserve()  -> held (atomic; refuses when it would exceed the cap)
//   settle()   -> spent exactly once, on success
//   release()  -> freed exactly once, on definitive failure
//   (ambiguity) -> the reservation stays held until reconcile() decides,
//                  bounded by its TTL so a crash cannot leak the cap forever.
//
// All transitions are compare-and-set on the StateStore, so two workers
// sharing a Redis/PostgreSQL store see one truth.

import type { StateStore } from '../state.ts';
import { addMoney, assertMoney, money, type Money } from './money.ts';

export type ReservationState = 'held' | 'settled' | 'released';

export interface Reservation {
  id: string;
  principalId: string;
  /** Business operation this reservation belongs to. */
  operationId: string;
  amount: Money;
  state: ReservationState;
  createdAt: string;
  expiresAt: string;
  settledAt?: string;
}

export interface SpendLimit {
  /** Currency code the cap is expressed in. */
  currency: string;
  decimals: number;
  /** Cap per operation, in minor units. */
  perOperation?: number;
  /** Cap over the window, in minor units. */
  perWindow?: number;
  /** Window length in seconds for perWindow. */
  windowSeconds?: number;
}

export interface BudgetOptions {
  store: StateStore;
  limits: SpendLimit[];
  prefix?: string;
  now?: () => number;
  /**
   * Allow a currency that has no configured limit. Default false when any
   * limit exists: an unlisted currency would otherwise have no cap at all.
   */
  allowUnconfiguredCurrencies?: boolean;
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export class SpendBudget {
  private readonly store: StateStore;
  private readonly limits: SpendLimit[];
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly allowUnconfigured: boolean | undefined;

  constructor(options: BudgetOptions) {
    this.store = options.store;
    this.limits = options.limits;
    this.prefix = options.prefix ?? 'payments:budget:';
    this.allowUnconfigured = options.allowUnconfiguredCurrencies;
    this.now = options.now ?? Date.now;
  }

  private limitFor(currency: string): SpendLimit | undefined {
    const limit = this.limits.find((entry) => entry.currency === currency);
    // Under a configured limit policy an unlisted currency has no cap at all,
    // so it is refused unless the host explicitly allows unconfigured ones.
    if (!limit && this.limits.length > 0 && this.allowUnconfigured !== true) {
      throw new BudgetExceededError(`No budget is configured for ${currency}; add a limit or set allowUnconfiguredCurrencies`);
    }
    return limit;
  }

  private windowKey(currency: string): string {
    const limit = this.limitFor(currency);
    const seconds = limit?.windowSeconds ?? 86400;
    return `${this.prefix}window:${currency}:${Math.floor(this.now() / (seconds * 1000))}`;
  }

  /** Seconds until the current accounting window rolls over (plus a margin). */
  private secondsToWindowEnd(currency?: string): number {
    const limit = currency ? this.limitFor(currency) : undefined;
    const seconds = limit?.windowSeconds ?? 86400;
    const span = seconds * 1000;
    return Math.max(60, Math.ceil(span / 1000 - (this.now() % span) / 1000) + 60);
  }

  private orderKey(reservation: Reservation): string {
    return `${reservation.createdAt}:${reservation.id}`;
  }

  /** Start of the current accounting window, in ms. */
  private windowStart(currency: string): number {
    const limit = this.limitFor(currency);
    const span = (limit?.windowSeconds ?? 86400) * 1000;
    return Math.floor(this.now() / span) * span;
  }

  private liveKey(currency: string): string {
    return `${this.prefix}live:${currency}`;
  }

  /**
   * The reservations that still count: held, or settled inside the current
   * window. Kept as an index so the work is bounded by what is live, not by
   * everything that ever happened - entries that stopped counting are pruned.
   * A store written by an older version has no index; it is rebuilt once from
   * the reservation history (the first window after an upgrade may therefore
   * start conservatively from what can be reconstructed).
   */
  private async liveReservations(currency: string): Promise<Reservation[]> {
    const key = this.liveKey(currency);
    let ids = await this.store.get<string[]>(key);
    if (ids === undefined) {
      const rebuilt: string[] = [];
      for (const entry of await this.store.list(`${this.prefix}reservation:`)) {
        if (!entry.endsWith(':lock')) rebuilt.push(entry.slice(`${this.prefix}reservation:`.length));
      }
      ids = rebuilt;
      if (this.store.add) await this.store.add(key, rebuilt);
      ids = (await this.store.get<string[]>(key)) ?? rebuilt;
    }
    const windowStart = this.windowStart(currency);
    const live: Reservation[] = [];
    const keep: string[] = [];
    for (const id of ids) {
      const reservation = await this.store.get<Reservation>(`${this.prefix}reservation:${id}`);
      if (!reservation || reservation.amount.format.code !== currency || reservation.state === 'released') continue;
      if (reservation.state === 'settled' && reservation.settledAt !== undefined && Date.parse(reservation.settledAt) < windowStart) continue;
      live.push(reservation);
      keep.push(id);
    }
    if (keep.length !== ids.length) await this.pruneIndex(key, ids, keep);
    return live;
  }

  /** Drop index entries that stopped counting; a concurrent writer's list is never lost. */
  private async pruneIndex(key: string, seen: string[], keep: string[]): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = (await this.store.get<string[]>(key)) ?? [];
      // Someone else changed the list since we read it: their version is fresher.
      if (current.length !== seen.length || current.some((id, index) => id !== seen[index])) return;
      if (!this.store.compareAndSet) return;
      if (await this.store.compareAndSet(key, current, keep)) return;
    }
  }

  /** Add a reservation id to the live index exactly once. */
  private async index(id: string, currency: string): Promise<void> {
    const key = this.liveKey(currency);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const stored = await this.store.get<string[]>(key);
      const current = stored ?? [];
      if (current.includes(id)) return;
      if (!this.store.compareAndSet || !this.store.add) throw new Error('Budget reservations need a state store with atomic compareAndSet and add');
      const wrote = stored === undefined
        ? await this.store.add(key, [id])
        : await this.store.compareAndSet(key, current, [...current, id]);
      if (wrote) return;
    }
    throw new BudgetExceededError(`Could not record reservation ${id} in the live index`);
  }

  /**
   * Reserve money atomically. Throws BudgetExceededError when the shared cap
   * would be exceeded by any concurrent holder. The reservation TTL bounds an
   * unresolved hold so a crash cannot leak the cap forever.
   *
   * Concurrency rule: after creating the reservation the window total is
   * re-derived from live reservations. When it is over the cap, only the
   * reservation that is LAST in a deterministic (createdAt, id) order keeps
   * its hold and re-checks; every other releases. Two workers can therefore
   * never both overspend - at worst one waits and proceeds.
   */
  async reserve(input: { id: string; principalId: string; operationId: string; amount: Money; ttlSeconds?: number }): Promise<Reservation> {
    const amount = assertMoney(input.amount);
    const limit = this.limitFor(amount.format.code);
    if (limit && limit.decimals !== amount.format.decimals) {
      throw new BudgetExceededError(`Budget for ${limit.currency} is configured with ${limit.decimals} decimals, amount has ${amount.format.decimals}`);
    }
    if (limit?.perOperation !== undefined && amount.minor > limit.perOperation) {
      throw new BudgetExceededError(`Amount ${amount.minor} exceeds the per-operation cap ${limit.perOperation} ${amount.format.code}`);
    }
    const ttl = input.ttlSeconds ?? 900;
    const at = this.now();
    const reservation: Reservation = {
      id: input.id,
      principalId: input.principalId,
      operationId: input.operationId,
      amount,
      state: 'held',
      createdAt: new Date(at).toISOString(),
      expiresAt: new Date(at + ttl * 1000).toISOString(),
    };
    const key = `${this.prefix}reservation:${input.id}`;
    // The same id must mean the same hold: a caller that reuses an id with
    // different terms would otherwise believe it holds more than it does.
    const sameHold = (existing: Reservation): Reservation => {
      if (existing.amount.minor !== amount.minor || existing.amount.format.code !== amount.format.code ||
          existing.amount.format.decimals !== amount.format.decimals || existing.amount.format.network !== amount.format.network ||
          existing.principalId !== input.principalId || existing.operationId !== input.operationId) {
        throw new BudgetExceededError(`Reservation ${input.id} already exists with different terms`);
      }
      return existing;
    };
    const already = await this.store.get<Reservation>(key);
    if (already) return sameHold(already);
    // Exactly one caller may create a reservation id.
    const won = (await this.store.incr(`${key}:lock`, 10)) === 1;
    if (!won) {
      const existing = await this.store.get<Reservation>(key);
      if (existing) return sameHold(existing);
      throw new BudgetExceededError(`Reservation ${input.id} is being created by another worker`);
    }
    try {
      // Re-check under the lock: a concurrent creator may have won just before us.
      const raced = await this.store.get<Reservation>(key);
      if (raced) return sameHold(raced);
      await this.store.set(key, reservation, ttl + 60);
      // Index our own hold before the cap re-check so it is never counted twice or missed.
      try {
        await this.index(input.id, amount.format.code);
      } catch (error) {
        await this.release(input.id);
        throw error;
      }
      if (limit?.perWindow === undefined) return reservation;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const live = await this.liveReservations(amount.format.code);
        const total = live.reduce((sum, item) => sum + item.amount.minor, 0);
        if (total <= limit.perWindow) return reservation;
        const last = live.reduce((a, b) => (this.orderKey(b) > this.orderKey(a) ? b : a));
        if (last.id !== input.id || attempt === 2) {
          await this.release(input.id);
          throw new BudgetExceededError(`Window cap ${limit.perWindow} ${amount.format.code} would be exceeded (${total} held)`);
        }
        // Last in order: another holder may release shortly; re-check.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await this.release(input.id);
      throw new BudgetExceededError(`Window cap ${limit.perWindow} ${amount.format.code} would be exceeded`);
    } finally {
      // The lock exists only to make creation exclusive - a stale one must
      // never block a retry after a crash or a refused reservation.
      await this.store.delete(`${key}:lock`);
    }
  }

  /** Sum of live reservations in this window (held or settled). */
  async windowTotal(currency: string): Promise<number> {
    const live = await this.liveReservations(currency);
    return live.reduce((sum, item) => sum + item.amount.minor, 0);
  }

  private async transition(id: string, from: ReservationState[], to: ReservationState): Promise<Reservation> {
    const key = `${this.prefix}reservation:${id}`;
    // Every transition is compare-and-set: a non-atomic store could let two
    // workers both settle (or settle and release) one hold, so it is refused.
    if (!this.store.compareAndSet) {
      throw new Error('Budget reservations need a state store with atomic compareAndSet (MemoryStore and the SQLite/PostgreSQL/Redis adapters provide it)');
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.store.get<Reservation>(key);
      if (!current) throw new Error(`Unknown reservation ${id}`);
      if (!from.includes(current.state)) throw new Error(`Reservation ${id} is ${current.state}, not ${from.join('/')}`);
      const next: Reservation = { ...current, state: to, ...(to === 'settled' ? { settledAt: new Date(this.now()).toISOString() } : {}) };
      // Settled spend must count for the whole accounting window, not just
      // until the hold's TTL: the record outlives the reservation.
      const wrote = to === 'settled'
        ? await this.store.compareAndSet(key, current, next, this.secondsToWindowEnd(current.amount.format.code))
        : await this.store.compareAndSet(key, current, next);
      if (wrote) return next;
    }
    throw new Error(`Reservation ${id} kept changing under us`);
  }

  /** Success: the held money becomes spent, exactly once. */
  async settle(id: string): Promise<Reservation> {
    return this.transition(id, ['held'], 'settled');
  }

  /** Definitive failure: the held money is freed, exactly once. */
  async release(id: string): Promise<Reservation> {
    return this.transition(id, ['held'], 'released');
  }

  /**
   * An ambiguous outcome (timeout, disconnect): the reservation stays held
   * until the provider evidence is checked. reconcile() then settles or
   * releases it - never both, never twice.
   */
  async reconcile(id: string, outcome: 'settled' | 'released'): Promise<Reservation> {
    return this.transition(id, ['held'], outcome);
  }

  /** Remaining headroom for a currency in the current window. */
  async remaining(currency: string): Promise<Money | undefined> {
    const limit = this.limitFor(currency);
    if (limit?.perWindow === undefined) return undefined;
    const used = await this.windowTotal(currency);
    const left = Math.max(0, limit.perWindow - used);
    return money(left, { code: currency, decimals: limit.decimals });
  }

  /** A total of several amounts - only ever of one currency. */
  static total(amounts: Money[]): Money | undefined {
    return amounts.reduce<Money | undefined>((sum, amount) => (sum ? addMoney(sum, amount) : amount), undefined);
  }
}
