/**
 * One small state interface for what the gateway keeps between requests in a
 * SHARED store: approval records, rate-limit counters, A2A tasks, the
 * operations journal and payment outcomes/budgets.
 *
 * OAuth clients, codes and tokens and MCP sessions are NOT kept here - they
 * are process-local Maps owned by their surfaces, so multi-instance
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
   * (one winner creates and notifies, the losers reuse it). Optional: a
   * store without it falls back to non-atomic behavior.
   */
  add?<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean>;
  /**
   * Whether take() is one atomic operation on this backend. The approval gate
   * refuses a store that does not guarantee it, because a non-atomic take can
   * hand the same approval to two concurrent calls. Built-in stores set it;
   * a custom store should set it true only when take is a single operation.
   */
  readonly takeIsAtomic?: boolean;
  /**
   * Compare-and-set: replace `expected` with `next` only when the current
   * value equals `expected` (by JSON value), returning whether it replaced.
   * Optional so existing stores keep working; the approval gate falls back to
   * get+set without it, which is NOT atomic across workers - production
   * adapters should implement it.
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
 * The default backend: one process, no dependencies. Good for a single
 * instance; use Redis/Postgres/SQLite when several instances must share state.
 */
export class MemoryStore implements StateStore {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  readonly takeIsAtomic = true;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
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

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.live(key)?.value as T | undefined;
  }

  async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    this.entries.set(key, { value, expiresAt: ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const entry = this.live(key);
    const next = (entry ? Number(entry.value) : 0) + 1;
    this.entries.set(key, {
      value: next,
      expiresAt: entry?.expiresAt ?? (ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined),
    });
    return next;
  }

  async take<T = unknown>(key: string): Promise<T | undefined> {
    const entry = this.live(key);
    this.entries.delete(key);
    return entry?.value as T | undefined;
  }

  async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
    if (this.live(key)) return false;
    this.entries.set(key, { value, expiresAt: ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : undefined });
    return true;
  }

  async compareAndSet<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean> {
    const entry = this.live(key);
    if (!entry || JSON.stringify(entry.value) !== JSON.stringify(expected)) return false;
    this.entries.set(key, {
      value: next,
      // An explicit ttl replaces the lifetime; without one the existing
      // lifetime is kept, so a conditional update never resurrects a key.
      expiresAt: ttlSeconds !== undefined ? this.now() + ttlSeconds * 1000 : entry.expiresAt,
    });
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
  }
}
