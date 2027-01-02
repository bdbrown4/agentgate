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

import { randomUUID } from 'node:crypto';
import type { StateStore } from '../state.ts';
import { addMoney, assertMoney, formatMoney, money, moneyFormat, type Money } from './money.ts';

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

export type ReservationTerms = Pick<Reservation, 'id' | 'principalId' | 'operationId' | 'amount'>;

// Engine-only cleanup after reserve() lost the store acknowledgement.
export const releaseInterruptedHold = Symbol('releaseInterruptedHold');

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

const limitFields = new Set<keyof SpendLimit>(['currency', 'decimals', 'perOperation', 'perWindow', 'windowSeconds']);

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

// Internal signal for idempotent cleanup. Direct callers still receive
// the original error message when they attempt to close a hold twice.
export class InactiveReservationError extends Error {}

export class SpendBudget {
  private readonly store: StateStore;
  private readonly limits: SpendLimit[];
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly allowUnconfigured: boolean | undefined;

  constructor(options: BudgetOptions) {
    this.store = options.store;
    if (!Array.isArray(options.limits) || (options.allowUnconfiguredCurrencies !== undefined && typeof options.allowUnconfiguredCurrencies !== 'boolean')) {
      throw new Error('Invalid spend budget options');
    }
    const currencies = new Set<string>();
    this.limits = options.limits.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some((key) => !limitFields.has(key as keyof SpendLimit))) {
        throw new Error('Unknown or invalid spend limit option');
      }
      const { currency, decimals, perOperation, perWindow, windowSeconds = 86400 } = entry;
      if (typeof currency !== 'string') throw new Error('Invalid spend limit currency');
      const format = moneyFormat(currency, decimals);
      if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > 9_000_000_000 || currencies.has(currency)) {
        throw new Error('Invalid or duplicate budget window');
      }
      currencies.add(currency);
      for (const cap of [perOperation, perWindow]) if (cap !== undefined) money(cap, format);
      return { currency, decimals, perOperation, perWindow, windowSeconds };
    });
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

  private async indexed(currency: string, id?: string): Promise<string[]> {
    const key = this.liveKey(currency);
    const deadline = Date.now() + 4000;
    do {
      const prior = this.limitFor(currency)?.perWindow !== undefined ? await this.store.get<string[]>(key) : undefined;
      if (prior && (id === undefined || prior.includes(id))) return prior;
      const list = prior ? [...prior] : (await this.store.list(`${this.prefix}reservation:`))
        .filter((entry) => !entry.endsWith(':lock'))
        .map((entry) => entry.slice(`${this.prefix}reservation:`.length));
      if (id !== undefined && !list.includes(id)) list.push(id);
      // Without a window cap, queries still return actual totals but writes
      // never have to maintain a list of every operation in the namespace.
      if (this.limitFor(currency)?.perWindow === undefined) return list;
      if (!this.store.compareAndSet || !this.store.add) throw new Error('Budget reservations need atomic add and compareAndSet');
      const wrote = prior === undefined ? await this.store.add(key, list) : await this.store.compareAndSet(key, prior, list);
      if (wrote) return list;
      await new Promise((resolve) => setTimeout(resolve, 1 + Math.floor(Math.random() * 15)));
    } while (Date.now() < deadline);
    throw new Error('Budget index busy, retry this operation');
  }

  private async locked<T>(id: string, work: (key: string, check: () => Promise<void>) => Promise<T>): Promise<T> {
    const key = `${this.prefix}reservation:${id}`;
    const lock = `${key}:lock`;
    const token = { owner: randomUUID() };
    const prior = await this.store.get<{status?: string}>(lock);
    if (!this.store.compareAndSet || !this.store.add) throw new Error('Budget reservations need atomic add and compareAndSet');
    const owns = async () => (await this.store.get<typeof token>(lock))?.owner === token.owner;
    try {
      const won = prior === undefined
        ? await this.store.add(lock, token, 10)
        : prior.status === 'released' && await this.store.compareAndSet<unknown>(lock, prior, token, 10);
      if (!won && !await owns()) throw new Error('Reservation busy, retry this operation');
    } catch (error) {
      if (!await owns()) throw error;
    }
    const check = async () => {
      if (!await this.store.compareAndSet!(lock, token, token, 10)) throw new Error('Reservation lease expired');
    };
    try {
      return await work(key, check);
    } finally {
      // A failed release heals at TTL. Never delete a successor's lock.
      await this.store.compareAndSet<unknown>(lock, token, { status: 'released' }, 10).catch(() => {});
    }
  }

  private async liveReservations(currency: string): Promise<Reservation[]> {
    const tracked = this.limitFor(currency)?.perWindow !== undefined;
    const ids = await this.indexed(currency);
    const windowStart = this.windowStart(currency);
    const active = (r?: Reservation): r is Reservation => !!r && r.amount.format.code === currency &&
      r.state !== 'released' && !(r.state === 'settled' && r.settledAt !== undefined && Date.parse(r.settledAt) < windowStart);
    const live: Reservation[] = [];
    const stale: string[] = [];
    for (let offset = 0; offset < ids.length; offset += 256) {
      const keys = ids.slice(offset, offset + 256).map((id) => `${this.prefix}reservation:${id}`);
      const rows = this.store.getMany
        ? await this.store.getMany<Reservation>(keys)
        : await Promise.all(keys.map((key) => this.store.get<Reservation>(key)));
      if (rows.length !== keys.length) throw new Error('Incomplete budget read');
      rows.forEach((row, i) => {
        if (active(row)) live.push(row);
        else if (tracked) stale.push(ids[offset + i]);
      });
    }
    // Remove stale entries in a bounded batch. Recheck under the same lock
    // as reserve and recovery so an old snapshot cannot prune a revived hold.
    if (stale.length) {
      const index = this.liveKey(currency);
      const remove = new Set<string>();
      const prune = async (position: number): Promise<void> => {
        if (position === Math.min(stale.length, 16)) {
          if (remove.size) await this.store.compareAndSet!(index, ids, ids.filter((id) => !remove.has(id)));
          return;
        }
        const id = stale[position];
        await this.locked(id, async (key) => {
          if (!active(await this.store.get<Reservation>(key))) remove.add(id);
          await prune(position + 1);
        });
      };
      // Losing a cleanup race must never count as a refusal.
      await prune(0).catch(() => {});
    }
    return live;
  }

  private match(existing: Reservation, terms: ReservationTerms): void {
    const { amount } = terms;
    if (existing.amount.minor !== amount.minor || existing.amount.format.code !== amount.format.code ||
        existing.amount.format.decimals !== amount.format.decimals || existing.amount.format.network !== amount.format.network ||
        existing.principalId !== terms.principalId || existing.operationId !== terms.operationId || existing.id !== terms.id) {
      throw new BudgetExceededError(`Reservation ${terms.id} already exists with different terms`);
    }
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
      throw new BudgetExceededError(`Amount ${formatMoney(amount)} exceeds the per-operation cap ${formatMoney(money(limit.perOperation, amount.format))}`);
    }
    const ttl = input.ttlSeconds ?? 900;
    if (!input.id || !input.principalId || !input.operationId || !Number.isSafeInteger(ttl) || ttl <= 0) {
      throw new Error('Invalid reservation');
    }
    return this.locked(input.id, async (key, check) => {
      const old = await this.store.get<Reservation>(key);
      if (old) {
        this.match(old, input);
        if (old.state === 'settled') return old;
      }
      const at = this.now();
      const reservation: Reservation = old?.state === 'held' && Date.parse(old.expiresAt) > at ? old : {
        id: input.id, principalId: input.principalId, operationId: input.operationId, amount, state: 'held',
        createdAt: old?.state === 'held' ? old.createdAt : new Date(at).toISOString(),
        expiresAt: new Date(at + ttl * 1000).toISOString(),
      };
      // Keep the exact terms and lifetime of an active reservation. A replay
      // still has to complete the cap check if a prior worker stopped there.
      const wrote = reservation === old || (old
        ? await this.store.compareAndSet!(key, old, reservation, ttl + 60)
        : await this.store.add!(key, reservation, ttl + 60));
      if (!wrote) throw new Error('Reservation changed, retry this operation');
      if (limit?.perWindow !== undefined) {
        // A crashed attempt may have created the row but never indexed it or
        // checked this window. Only a completed check authorizes dispatch.
        await this.indexed(amount.format.code, input.id);
        for (let attempt = 0; attempt < 3; attempt++) {
          const live = await this.liveReservations(amount.format.code);
          if (!live.some((row) => row.id === input.id)) throw new Error('Reservation missing from live index');
          const total = live.reduce((sum, item) => sum + item.amount.minor, 0);
          if (total <= limit.perWindow) break;
          const last = live.reduce((a, b) => (this.orderKey(b) > this.orderKey(a) ? b : a));
          if (last.id !== input.id || attempt === 2) {
            await check();
            if (!await this.store.compareAndSet!<Reservation>(key, reservation, { ...reservation, state: 'released' }, 60)) {
              throw new Error('Reservation changed, retry this operation');
            }
            throw new BudgetExceededError(`Window cap ${formatMoney(money(limit.perWindow, amount.format))} would be exceeded`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      await check();
      return reservation;
    });
  }

  /** Repair the budget from a confirmed provider result, even after an expired hold. */
  async recordSettlement(terms: Pick<Reservation, 'id' | 'principalId' | 'operationId' | 'amount'>): Promise<void> {
    const amount = assertMoney(terms.amount);
    await this.locked(terms.id, async (key, check) => {
      const old = await this.store.get<Reservation>(key);
      if (old) this.match(old, terms);
      const code = amount.format.code;
      if (old?.state !== 'settled') {
        const at = new Date(this.now()).toISOString();
        const ttl = this.secondsToWindowEnd(code);
        const row: Reservation = { ...terms, amount, state: 'settled', settledAt: at, createdAt: old?.createdAt ?? at,
          expiresAt: new Date(this.now() + ttl * 1000).toISOString() };
        const wrote = old ? await this.store.compareAndSet!(key, old, row, ttl) : await this.store.add!(key, row, ttl);
        if (!wrote) throw new Error('Reservation changed during settlement');
      }
      if (this.limitFor(code)?.perWindow !== undefined) await this.indexed(code, terms.id);
      await check();
    });
  }

  /** The sum of live holds plus confirmed spend in this window. */
  async windowTotal(currency: string): Promise<number> {
    const live = await this.liveReservations(currency);
    return live.reduce((sum, item) => sum + item.amount.minor, 0);
  }

  async [releaseInterruptedHold](terms: ReservationTerms): Promise<Reservation> {
    return this.transition(terms.id, ['held'], 'released', terms);
  }

  private async transition(
    id: string, from: ReservationState[], to: ReservationState, expected?: ReservationTerms,
  ): Promise<Reservation> {
    const key = `${this.prefix}reservation:${id}`;
    // Every transition is compare-and-set: a non-atomic store could let two
    // workers both settle (or settle and release) one hold, so it is refused.
    if (!this.store.compareAndSet) {
      throw new Error('Budget reservations need a state store with atomic compareAndSet (MemoryStore and the SQLite/PostgreSQL/Redis adapters provide it)');
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.store.get<Reservation>(key);
      if (!current) throw new InactiveReservationError(`Unknown reservation ${id}`);
      if (!from.includes(current.state)) throw new InactiveReservationError(`Reservation ${id} is ${current.state}, not ${from.join('/')}`);
      if (expected) this.match(current, expected);
      const next: Reservation = { ...current, state: to, ...(to === 'settled' ? { settledAt: new Date(this.now()).toISOString() } : {}) };
      // Settled spend must count for the whole accounting window, not just
      // until the hold's TTL: the record outlives the reservation.
      const wrote = to === 'settled'
        ? await this.store.compareAndSet(key, current, next, this.secondsToWindowEnd(current.amount.format.code))
        : await this.store.compareAndSet(key, current, next, 60);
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
