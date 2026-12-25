/**
 * Postgres-backed StateStore. You bring the client (`pg`, `postgres`, ...);
 * this module only calls query(sql, params), so the gateway keeps zero
 * runtime dependencies.
 *
 * The adapter creates its table on first use. Values are stored as JSON text;
 * expiry timestamps are epoch milliseconds set by the gateway.
 */
import type { StateStore } from '../state.ts';
import { sameStateJson } from './json.ts';

/** The subset of a Postgres client the adapter needs. */
export interface PostgresLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface PostgresStoreOptions {
  /** Table name. Default 'agentgate_state'. Created if missing. */
  table?: string;
}

/** JSON text for a stored value; undefined is a valid expectation and binds as SQL NULL. */
const jsonOrNull = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

export function createPostgresStore(client: PostgresLike, options: PostgresStoreOptions = {}): StateStore {
  const table = options.table ?? 'agentgate_state';
  // The table name is interpolated, so it must be a plain identifier.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`Invalid state table name: ${table}`);

  let ready: Promise<unknown> | undefined;
  const ensureTable = () => {
    ready ??= client.query(
      `CREATE TABLE IF NOT EXISTS ${table} (key text PRIMARY KEY, value text NOT NULL, expires_at bigint)`,
    );
    return ready;
  };

  const now = () => Date.now();
  const live = `(${table}.expires_at IS NULL OR ${table}.expires_at > $2)`;

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      await ensureTable();
      const { rows } = await client.query(`SELECT value, expires_at FROM ${table} WHERE key = $1`, [key]);
      const row = rows[0];
      if (!row) return undefined;
      if (row.expires_at !== null && Number(row.expires_at) <= now()) {
        // Another worker may have renewed this key since the SELECT.
        await client.query(`DELETE FROM ${table} WHERE key = $1 AND expires_at = $2`, [key, row.expires_at]);
        return undefined;
      }
      return JSON.parse(String(row.value)) as T;
    },

    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      await ensureTable();
      const expiresAt = ttlSeconds !== undefined ? now() + ttlSeconds * 1000 : null;
      await client.query(
        `INSERT INTO ${table} (key, value, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
        [key, JSON.stringify(value), expiresAt],
      );
    },

    async delete(key: string): Promise<void> {
      await ensureTable();
      await client.query(`DELETE FROM ${table} WHERE key = $1`, [key]);
    },

    async incr(key: string, ttlSeconds?: number): Promise<number> {
      await ensureTable();
      const t = now();
      const expiresAt = ttlSeconds !== undefined ? t + ttlSeconds * 1000 : null;
      const { rows } = await client.query(
        `INSERT INTO ${table} (key, value, expires_at) VALUES ($1, '1', $3)
         ON CONFLICT (key) DO UPDATE SET
           value = CASE WHEN ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= $2 THEN '1'
                        ELSE ((CASE WHEN ${table}.value ~ '^[0-9]+$' THEN ${table}.value ELSE '0' END)::bigint + 1)::text END,
           expires_at = CASE WHEN ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= $2 THEN $3
                             ELSE ${table}.expires_at END
         RETURNING value`,
        [key, t, expiresAt],
      );
      return Number(rows[0]?.value ?? 1);
    },

    async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
      await ensureTable();
      const expiresAt = ttlSeconds !== undefined ? now() + ttlSeconds * 1000 : null;
      const { rows } = await client.query(
        `INSERT INTO ${table} (key, value, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
         WHERE ${table}.expires_at IS NOT NULL AND ${table}.expires_at <= $4
         RETURNING key`,
        [key, JSON.stringify(value), expiresAt, now()],
      );
      return rows.length > 0;
    },

    async take<T = unknown>(key: string): Promise<T | undefined> {
      await ensureTable();
      const { rows } = await client.query(
        `DELETE FROM ${table} WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2) RETURNING value`,
        [key, now()],
      );
      return rows[0] ? (JSON.parse(String(rows[0].value)) as T) : undefined;
    },
    takeIsAtomic: true,

    async list(prefix = ''): Promise<string[]> {
      await ensureTable();
      const { rows } = await client.query(
        `SELECT key FROM ${table} WHERE starts_with(key, $1) AND (expires_at IS NULL OR expires_at > $2) ORDER BY key`,
        [prefix, now()],
      );
      return rows.map((row) => String(row.key));
    },

    async clear(): Promise<void> {
      await ensureTable();
      await client.query(`DELETE FROM ${table}`);
    },

    async compareAndSet<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean> {
      await ensureTable();
      const t = now();
      const params: unknown[] = [key, jsonOrNull(expected), JSON.stringify(next), t];
      let sql = `UPDATE ${table} SET value = $3 WHERE key = $1 AND value = $2 AND (expires_at IS NULL OR expires_at > $4)`;
      if (ttlSeconds !== undefined) {
        params.push(t + ttlSeconds * 1000);
        sql = `UPDATE ${table} SET value = $3, expires_at = $5 WHERE key = $1 AND value = $2 AND (expires_at IS NULL OR expires_at > $4)`;
      }
      const write = async () => (await client.query(`${sql} RETURNING key`, params)).rows.length > 0;
      if (await write()) return true;
      const { rows } = await client.query(`SELECT value, expires_at FROM ${table} WHERE key = $1`, [key]);
      const raw = rows[0]?.value;
      if (typeof raw !== 'string' || raw === params[1] || !sameStateJson(raw, params[1] as string | null)) return false;
      params[1] = raw;
      params[3] = now();
      return write();
    },
  };
}
