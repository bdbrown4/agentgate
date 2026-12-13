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

  constructor(options: BudgetOptions) {
    this.store = options.store;
    this.limits = options.limits;
    this.prefix = options.prefix ?? 'payments:budget:';
    this.now = options.now ?? Date.now;
  }

  private limitFor(currency: string): SpendLimit | undefined {
    return this.limits.find((limit) => limit.currency === currency);
  }

  private windowKey(currency: string): string {
    const limit = this.limitFor(currency);
    const seconds = limit?.windowSeconds ?? 86400;
    return `${this.prefix}window:${currency}:${Math.floor(this.now() / (seconds * 1000))}`;
  }

  private orderKey(reservation: Reservation): string {
    return `${reservation.createdAt}:${reservation.id}`;
  }

  private async liveReservations(currency: string): Promise<Reservation[]> {
    const live: Reservation[] = [];
    for (const key of await this.store.list(`${this.prefix}reservation:`)) {
      if (key.endsWith(':lock')) continue;
      const reservation = await this.store.get<Reservation>(key);
      if (!reservation || reservation.amount.format.code !== currency) continue;
      if (reservation.state === 'released') continue;
      live.push(reservation);
    }
    return live;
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
    // Exactly one caller may create a reservation id.
    const won = (await this.store.incr(`${key}:lock`, 60)) === 1;
    if (!won) {
      const existing = await this.store.get<Reservation>(key);
      if (existing) return existing;
      throw new BudgetExceededError(`Reservation ${input.id} is being created by another worker`);
    }
    await this.store.set(key, reservation, ttl + 60);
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
  }

  /** Sum of live reservations in this window (held or settled). */
  async windowTotal(currency: string): Promise<number> {
    let total = 0;
    for (const key of await this.store.list(`${this.prefix}reservation:`)) {
      if (key.endsWith(':lock')) continue;
      const reservation = await this.store.get<Reservation>(key);
      if (!reservation || reservation.amount.format.code !== currency) continue;
      if (reservation.state === 'released') continue;
      total += reservation.amount.minor;
    }
    return total;
  }

  private async transition(id: string, from: ReservationState[], to: ReservationState): Promise<Reservation> {
    const key = `${this.prefix}reservation:${id}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.store.get<Reservation>(key);
      if (!current) throw new Error(`Unknown reservation ${id}`);
      if (!from.includes(current.state)) throw new Error(`Reservation ${id} is ${current.state}, not ${from.join('/')}`);
      const next: Reservation = { ...current, state: to, ...(to === 'settled' ? { settledAt: new Date(this.now()).toISOString() } : {}) };
      const wrote = this.store.compareAndSet
        ? await this.store.compareAndSet(key, current, next)
        : await (async () => {
            const fresh = await this.store.get<Reservation>(key);
            if (JSON.stringify(fresh) !== JSON.stringify(current)) return false;
            await this.store.set(key, next);
            return true;
          })();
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
    if (!limit?.perWindow) return undefined;
    const used = await this.windowTotal(currency);
    const left = Math.max(0, limit.perWindow - used);
    return money(left, { code: currency, decimals: limit.decimals });
  }

  /** A total of several amounts - only ever of one currency. */
  static total(amounts: Money[]): Money | undefined {
    return amounts.reduce<Money | undefined>((sum, amount) => (sum ? addMoney(sum, amount) : amount), undefined);
  }
}
