import { sameStateJson } from './state/json.ts';

/**
 * One small state interface for what the gateway keeps between requests in a
 * SHARED store: OAuth clients, codes, access and refresh tokens, approval
 * records, rate-limit counters, A2A tasks, the operations journal and
 * payment outcomes/budgets.
 *
 * MCP sessions are NOT kept here. They are process-local, so multi-instance
 * deployments need sticky routing for them (see docs/multi-instance.md).
 *
 * The in-memory default lives in this file; Redis, Postgres and SQLite
 * adapters are subpath exports (`@bdbrown4/agentgate/state/redis`, ...) that
 * take a client you already own - the core never imports a driver.
 *
 * Values must be JSON-serializable. All methods are async so a networked
 * backend can implement the same contract.
 */
export interface StateStore {
  /** The stored value, or undefined when missing or expired. */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** Ordered, batched reads. Missing and expired keys return undefined at the same index. */
  getMany?<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]>;
  /** Store a value, optionally expiring after ttlSeconds. */
  set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Atomic increment (creates at 1). ttlSeconds applies only when the key is
   * created, so a fixed window is not extended by later increments.
   */
  incr(key: string, ttlSeconds?: number): Promise<number>;
  /** Atomic get-and-delete: single-use codes and approvals are handed out once. */
  take<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * Atomic set-if-absent: store the value only when no live entry exists,
   * returning whether it was stored. Used to deduplicate concurrent work
   * (one winner creates and notifies, the losers reuse it). Required for
   * approvals, shared A2A task stores, ACP checkout and MPP delivery.
   */
  add?<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean>;
  /**
   * Whether take() is one atomic operation on this backend. Both the approval
   * gate and built-in OAuth require this guarantee for single-use records.
   * Built-in stores set it when supported by their backing client;
   * a custom store should set it true only when take is a single operation.
   */
  readonly takeIsAtomic?: boolean;
  /**
   * Compare-and-set: replace `expected` with `next` only when the current
   * value equals `expected` (by JSON value), returning whether it replaced.
   * Optional for older custom stores. Decisions that need atomicity,
   * including human approval, require this method.
   */
  compareAndSet?<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean>;
  /** Live keys, optionally filtered by prefix, sorted. */
  list(prefix?: string): Promise<string[]>;
  clear(): Promise<void>;
}

interface Entry {
  value: unknown;
  expiresAt?: number;
}

/**
 * A binary min-heap of (key, expiresAt) pairs, so expiring entries costs
 * O(expired × log n) instead of scanning every stored key. Entries are
 * advisory: the map is the source of truth, and a heap entry whose key was
 * overwritten or deleted is skipped on pop.
 */
class ExpiryHeap {
  private readonly items: Array<{ key: string; expiresAt: number }> = [];

  get size(): number {
    return this.items.length;
  }

  push(key: string, expiresAt: number): void {
    const items = this.items;
    items.push({ key, expiresAt });
    let i = items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (items[parent]!.expiresAt <= items[i]!.expiresAt) break;
      [items[parent], items[i]] = [items[i]!, items[parent]!];
      i = parent;
    }
  }

  peek(): { key: string; expiresAt: number } | undefined {
    return this.items[0];
  }

  pop(): { key: string; expiresAt: number } | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0 && last) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < items.length && items[left]!.expiresAt < items[smallest]!.expiresAt) smallest = left;
        if (right < items.length && items[right]!.expiresAt < items[smallest]!.expiresAt) smallest = right;
        if (smallest === i) break;
        [items[smallest], items[i]] = [items[i]!, items[smallest]!];
        i = smallest;
      }
    }
    return top;
  }

  clear(): void {
    this.items.length = 0;
  }
}

/**
 * The default backend: one process, no dependencies. Good for a single
 * instance; use Redis/Postgres/SQLite when several instances must share state.
 *
 * Expiry is bounded: a min-heap tracks deadlines so cleanup costs work in
 * the number of EXPIRED entries, not the number stored, and an unref'd
 * interval releases expired entries even while the process is idle. Keys
 * without a TTL are never swept.
 */
export class MemoryStore implements StateStore {
  private readonly entries = new Map<string, Entry>();
  private readonly expiries = new ExpiryHeap();
  private readonly now: () => number;
  private readonly timer?: ReturnType<typeof setInterval>;
  readonly takeIsAtomic = true;

  constructor(options: { now?: () => number; pruneIntervalMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    const interval = options.pruneIntervalMs ?? 60_000;
    if (interval > 0) {
      // unref: the sweep must never keep a finished process alive.
      this.timer = setInterval(() => this.prune(), interval);
      this.timer.unref?.();
    }
  }

  /** Entries currently retained (live or not yet swept). Inspects only. */
  get retainedEntries(): number {
    return this.entries.size;
  }

  /**
   * Drop every entry whose deadline has passed. Costs work proportional to
   * the number of EXPIRED entries (plus skipped stale heap items), never a
   * scan of all stored keys. Runs lazily on writes and on the idle timer.
   */
  prune(): number {
    const now = this.now();
    let removed = 0;
    for (let top = this.expiries.peek(); top && top.expiresAt <= now; top = this.expiries.peek()) {
      this.expiries.pop();
      const entry = this.entries.get(top.key);
      // Skip stale heap items: the key was deleted, overwritten with a
      // later deadline, or refreshed to a longer lifetime.
      if (entry && entry.expiresAt === top.expiresAt) {
        this.entries.delete(top.key);
        removed++;
      }
    }
    return removed;
  }

  /** Stop the idle sweep timer. */
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private arm(key: string, expiresAt: number | undefined): void {
    if (expiresAt !== undefined) this.expiries.push(key, expiresAt);
  }

  /** Drop the entry if it has expired. Every operation goes through this. */
  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** Synchronous read for legacy in-memory callers of OAuthServer.verify(). */
  getSync<T = unknown>(key: string): T | undefined {
    return structuredClone(this.live(key)?.value) as T | undefined;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.getSync<T>(key);
  }

  async getMany<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]> {
    return keys.map(key => this.getSync<T>(key));
  }

  async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined;
    this.entries.set(key, { value: structuredClone(value), expiresAt });
    this.arm(key, expiresAt);
    this.prune();
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const entry = this.live(key);
    const next = (entry ? Number(entry.value) : 0) + 1;
    const expiresAt = entry?.expiresAt ?? (ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined);
    this.entries.set(key, { value: structuredClone(next), expiresAt });
    if (!entry) this.arm(key, expiresAt);
    this.prune();
    return next;
  }

  async take<T = unknown>(key: string): Promise<T | undefined> {
    const entry = this.live(key);
    this.entries.delete(key);
    return entry?.value as T | undefined;
  }

  async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
    if (this.live(key)) return false;
    const expiresAt = ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined;
    this.entries.set(key, { value: structuredClone(value), expiresAt });
    this.arm(key, expiresAt);
    this.prune();
    return true;
  }

  async compareAndSet<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean> {
    const entry = this.live(key);
    if (!entry || !sameStateJson(JSON.stringify(entry.value), JSON.stringify(expected))) return false;
    const expiresAt = ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : entry.expiresAt;
    this.entries.set(key, { value: next, expiresAt });
    if (expiresAt !== entry.expiresAt) this.arm(key, expiresAt);
    this.prune();
    return true;
  }

  async list(prefix = ''): Promise<string[]> {
    const keys: string[] = [];
    for (const key of this.entries.keys()) {
      if (this.live(key) && key.startsWith(prefix)) keys.push(key);
    }
    return keys.sort();
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.expiries.clear();
  }
}
