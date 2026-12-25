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
}

/** JSON text for a stored value; undefined is a valid expectation and binds as SQL NULL. */
const jsonOrNull = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

export function createSqliteStore(client: SqliteLike, options: SqliteStoreOptions = {}): StateStore {
  const table = options.table ?? 'agentgate_state';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`Invalid state table name: ${table}`);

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

    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      set.run(key, JSON.stringify(value), ttlSeconds !== undefined ? now() + ttlSeconds * 1000 : null);
    },

    async delete(key: string): Promise<void> {
      del.run(key);
    },

    async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
      const t = now();
      const row = add.get(key, JSON.stringify(value), ttlSeconds !== undefined ? t + ttlSeconds * 1000 : null, t);
      return row !== undefined;
    },

    async incr(key: string, ttlSeconds?: number): Promise<number> {
      const t = now();
      const row = incr.get(key, ttlSeconds !== undefined ? t + ttlSeconds * 1000 : null, t, t);
      return Number(row?.value ?? 1);
    },

    async take<T = unknown>(key: string): Promise<T | undefined> {
      const row = take.get(key, now());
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
          ? casTtl.run(JSON.stringify(next), t + ttlSeconds * 1000, key, expectedJson, t)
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
