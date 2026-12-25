/**
 * SQLite-backed StateStore on the built-in `node:sqlite` (Node 22.5+, no
 * dependency). Any client with prepare().run/get/all works, so better-sqlite3
 * fits too.
 *
 *   import { DatabaseSync } from 'node:sqlite';
 *   import { createSqliteStore } from '@bdbrown4/agentgate/state/sqlite';
 *   const store = createSqliteStore(new DatabaseSync('gateway.db'));
 */
import type { StateStore } from '../state.ts';
import { sameStateJson } from './json.ts';

/** The subset of a SQLite client the adapter needs (node:sqlite or better-sqlite3). */
export interface SqliteLike {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  };
}

export interface SqliteStoreOptions {
  /** Table name. Default 'agentgate_state'. Created if missing. */
  table?: string;
  /** Time to wait for a concurrent SQLite writer, including during setup. Default 5000. */
  busyTimeoutMs?: number;
}

/** JSON text for a stored value; undefined is a valid expectation and binds as SQL NULL. */
const jsonOrNull = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

export function createSqliteStore(client: SqliteLike, options: SqliteStoreOptions = {}): StateStore {
  const table = options.table ?? 'agentgate_state';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`Invalid state table name: ${table}`);

  const timeout = options.busyTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) throw new Error('Invalid SQLite busy timeout');
  client.prepare(`PRAGMA busy_timeout = ${timeout}`).all();
  client.prepare(
    `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)`,
  ).run();

  const now = () => Date.now();
  const get = client.prepare(`SELECT value, expires_at FROM ${table} WHERE key = ?`);
  const del = client.prepare(`DELETE FROM ${table} WHERE key = ?`);
  // Another connection may have renewed this key since the SELECT.
  const delExpired = client.prepare(`DELETE FROM ${table} WHERE key = ? AND expires_at = ?`);
  const set = client.prepare(
    `INSERT INTO ${table} (key, value, expires_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
  );
  // Drain RETURNING statements through SQLITE_DONE. The first row is
  // provisional until the statement commits. A busy commit must throw.
  // One statement: increment, or reset the counter if the window expired.
  const incr = client.prepare(
    `INSERT INTO ${table} (key, value, expires_at) VALUES (?, '1', ?)
     ON CONFLICT (key) DO UPDATE SET
       value = CASE WHEN ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= ? THEN '1'
                    ELSE CAST(${table}.value AS INTEGER) + 1 END,
       expires_at = CASE WHEN ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= ? THEN excluded.expires_at
                         ELSE ${table}.expires_at END
     RETURNING value`,
  );
  // One statement: insert, or replace only an expired row.
  const add = client.prepare(
    `INSERT INTO ${table} (key, value, expires_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
     WHERE ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= ?
     RETURNING key`,
  );
  // One statement: delete-and-return is a single-use handoff.
  const take = client.prepare(
    `DELETE FROM ${table} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?) RETURNING value`,
  );
  const list = client.prepare(
    `SELECT key FROM ${table} WHERE substr(key, 1, length(?)) = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key`,
  );
  // A bounded sweep removes expired keys that are never read again.
  const sweep = client.prepare(
    `DELETE FROM ${table} WHERE key IN (SELECT key FROM ${table} WHERE expires_at <= ? LIMIT 128) AND expires_at <= ?`,
  );
  let calls = 0;
  const cleanup = () => {
    if (++calls % 64 === 0) {
      const cutoff = now();
      sweep.run(cutoff, cutoff);
    }
  };
  const clear = client.prepare(`DELETE FROM ${table}`);
  // One statement: compare-and-set is atomic, so exactly one writer wins.
  const cas = client.prepare(
    `UPDATE ${table} SET value = ? WHERE key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
  );
  const casTtl = client.prepare(
    `UPDATE ${table} SET value = ?, expires_at = ? WHERE key = ? AND value = ? AND (expires_at IS NULL OR expires_at > ?)`,
  );

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const row = get.get(key);
      if (!row) return undefined;
      if (row.expires_at !== null && Number(row.expires_at) <= now()) {
        delExpired.run(key, row.expires_at);
        return undefined;
      }
      return JSON.parse(String(row.value)) as T;
    },

    async getMany<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]> {
      const found = new Map<string, T>();
      const t = now();
      for (let i = 0; i < keys.length; i += 256) {
        const chunk = keys.slice(i, i + 256);
        const rows = client.prepare(
          `SELECT key, value FROM ${table} WHERE (expires_at IS NULL OR expires_at > ?) AND key IN (${chunk.map(() => '?').join(',')})`,
        ).all(t, ...chunk);
        for (const row of rows) found.set(String(row.key), JSON.parse(String(row.value)) as T);
      }
      return keys.map(key => found.get(key));
    },

    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      cleanup();
      set.run(key, JSON.stringify(value), ttlSeconds !== undefined ? now() + Math.ceil(ttlSeconds * 1000) : null);
    },

    async delete(key: string): Promise<void> {
      del.run(key);
    },

    async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
      cleanup();
      const t = now();
      const row = add.all(key, JSON.stringify(value), ttlSeconds !== undefined ? t + Math.ceil(ttlSeconds * 1000) : null, t)[0];
      return row !== undefined;
    },

    async incr(key: string, ttlSeconds?: number): Promise<number> {
      cleanup();
      const t = now();
      const row = incr.all(key, ttlSeconds !== undefined ? t + Math.ceil(ttlSeconds * 1000) : null, t, t)[0];
      if (!row) throw new Error('SQLite did not commit an increment');
      return Number(row.value);
    },

    async take<T = unknown>(key: string): Promise<T | undefined> {
      const row = take.all(key, now())[0];
      return row ? (JSON.parse(String(row.value)) as T) : undefined;
    },
    takeIsAtomic: true,

    async list(prefix = ''): Promise<string[]> {
      return list.all(prefix, prefix, now()).map((row) => String(row.key));
    },

    async clear(): Promise<void> {
      clear.run();
    },

    async compareAndSet<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean> {
      const write = (expectedJson: string | null) => {
        const t = now();
        const result = ttlSeconds !== undefined
          ? casTtl.run(JSON.stringify(next), t + Math.ceil(ttlSeconds * 1000), key, expectedJson, t)
          : cas.run(JSON.stringify(next), key, expectedJson, t);
        return Number((result as { changes?: number }).changes ?? 0) > 0;
      };
      const before = jsonOrNull(expected);
      if (write(before)) return true;
      const raw = get.get(key)?.value;
      return typeof raw === 'string' && raw !== before && sameStateJson(raw, before) && write(raw);
    },
  };
}
