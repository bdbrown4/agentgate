import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStore, type SqliteLike } from '../src/state/sqlite.ts';
import { createPostgresStore } from '../src/state/postgres.ts';

test('sqlite: expiry cleanup preserves a concurrent replacement without a deadline', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const client: SqliteLike = db;
    const reader = createSqliteStore({
      prepare(sql) {
        const stmt = client.prepare(sql);
        if (!sql.startsWith('SELECT value, expires_at')) return stmt;
        return {
          run: stmt.run.bind(stmt),
          all: stmt.all.bind(stmt),
          get(...args) {
            const snapshot = stmt.get(...args);
            // Deterministically interleave a completed write before get() cleans up.
            if (args[0] === 'reuse') {
              db.prepare('UPDATE agentgate_state SET value = ?, expires_at = NULL WHERE key = ?')
                .run(JSON.stringify('new'), 'reuse');
            }
            return snapshot;
          },
        };
      },
    });
    const observer = createSqliteStore(db);
    await reader.set('reuse', 'old', 0);
    assert.equal(await reader.get('reuse'), undefined);
    assert.equal(await observer.get('reuse'), 'new');
    await reader.set('expired', 'old', 0);
    assert.equal(await reader.get('expired'), undefined);
    assert.equal(db.prepare('SELECT 1 FROM agentgate_state WHERE key = ?').get('expired'), undefined);
  } finally {
    db.close();
  }
});

const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;
test('postgres: expiry cleanup preserves a renewed row from another connection', { skip: !postgresUrl }, async () => {
  const { Client } = createRequire(import.meta.url)('pg');
  const table = `agentgate_expiry_${process.pid}_${Date.now()}`;
  const a = new Client({ connectionString: postgresUrl });
  const b = new Client({ connectionString: postgresUrl });
  try {
    await Promise.all([a.connect(), b.connect()]);
    const writer = createPostgresStore(b, { table });
    const reader = createPostgresStore({
      async query(sql, params) {
        const snapshot = await a.query(sql, params);
        if (sql.startsWith('SELECT value, expires_at') && params?.[0] === 'reuse') {
          await writer.set('reuse', 'new', 60);
        }
        return snapshot;
      },
    }, { table });
    await reader.set('reuse', 'old', 0);
    assert.equal(await reader.get('reuse'), undefined);
    assert.equal(await writer.get('reuse'), 'new');
    await reader.set('expired', 'old', 0);
    assert.equal(await reader.get('expired'), undefined);
    assert.equal((await b.query(`SELECT 1 FROM ${table} WHERE key = $1`, ['expired'])).rowCount, 0);
  } finally {
    await a.query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
    await Promise.all([a.end(), b.end()]);
  }
});
