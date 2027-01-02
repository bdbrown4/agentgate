// ── Operations-journal migration for an EXCLUSIVE cutover from 2.0.1 ──
//
// The operations journal is NOT safe to share between npm 2.0.1 and this
// version: 2.0.1 reads `operations:<id>`, this version reads
// `operations:op:<id>`, and a record copied forward once is never updated
// again when either side transitions it. Stop every instance before
// migrating, then start only the target version (see docs/operations.md,
// "Storage layout and upgrading from 2.0.1").
//
//   forward  (2.0.1 -> this version): operations:<id>     -> operations:op:<id>
//   rollback (this version -> 2.0.1): operations:op:<id>  -> operations:<id>
//
// Forward is always safe: only shape-valid OperationRecord values are
// copied, the source key is never deleted, and the copy is idempotent.
//
// Rollback is REFUSED - nothing is written, exit code 3 - as soon as the
// journal holds one payment operation created by this version. Those are
// keyed by owner (`pay2:<scope>:<key>`) and were sent to the provider under
// that scoped key. 2.0.1 keys a payment by the client key alone and sends the
// raw key, so no 2.0.1 record can carry the original provider key, the
// receipt's operation id, an unresolved outcome, or two owners who used one
// client key. Copying the record across would let 2.0.1 capture the same
// purchase again; there is no faithful translation, so there is no override.
//
// Shipped in the package as `agentgate operations-migrate` (dry run unless
// --apply is given):
//   npx @bdbrown4/agentgate operations-migrate --store sqlite --file operations.db --to op
//   npx @bdbrown4/agentgate operations-migrate --store redis --url redis://127.0.0.1:6379 --to op
//   npx @bdbrown4/agentgate operations-migrate --store postgres --url-env DATABASE_URL --to op
//   ... --to legacy   # rollback direction (refused once scoped payments exist)
//   ... --apply       # actually write

import { statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { StateStore } from './state.ts';
import { createSqliteStore } from './state/sqlite.ts';
import { createRedisStore, type RedisLike } from './state/redis.ts';
import { createPostgresStore, type PostgresLike } from './state/postgres.ts';
import { isDowngradeFence, type OperationRecord } from './operations.ts';
import { SCOPED_PAYMENT_ID_PREFIX } from './payments/engine.ts';

/** Exit code of a refused rollback: distinct from a usage error (1). */
export const MIGRATE_REFUSED = 3;

export type BlockedState = 'in-flight' | 'unresolved' | 'failed' | 'settled';

export interface BlockedRecord {
  key: string;
  id: string;
  status: OperationRecord['status'];
  state: BlockedState;
}

export interface MigrateOptions {
  /** 'op' = forward (2.0.1 -> this version); 'legacy' = rollback. */
  to: 'op' | 'legacy';
  /** Write the copies. Without it the run only reports. */
  apply?: boolean;
  /** The journal prefix. Default 'operations:'. */
  prefix?: string;
  log?: (line: string) => void;
}

export interface MigrateResult {
  to: 'op' | 'legacy';
  applied: boolean;
  copied: number;
  skipped: number;
  /** Non-empty when a rollback was refused; nothing was written then. */
  blocked: BlockedRecord[];
}

const blockedState = (record: OperationRecord): BlockedState => {
  if (record.status === 'pending' || record.status === 'running') return 'in-flight';
  if (record.status === 'succeeded') return 'settled';
  if (record.status === 'reconciled') return record.reconciledAs === 'succeeded' ? 'settled' : record.reconciledAs === 'failed' ? 'failed' : 'unresolved';
  if (record.status === 'unknown') return 'unresolved';
  return 'failed'; // failed or cancelled: nothing was captured, but 2.0.1 would run the key again
};

/**
 * The form of a record 2.0.1 reads correctly. The 2.0.1 payment engine
 * answers "already paid" for ANY reconciled payment, so a reconciliation that
 * concluded failure is written back as the plain `failed` 2.0.1 does
 * understand (same error text, never re-dispatched under its key).
 */
const forLegacyReader = (record: OperationRecord): OperationRecord =>
  record.id.startsWith('pay:') && record.status === 'reconciled' && record.reconciledAs === 'failed'
    ? { ...record, status: 'failed', error: record.error ?? 'reconciled as failed at the provider' }
    : record;

export async function migrateOperations(store: StateStore, options: MigrateOptions): Promise<MigrateResult> {
  const prefix = options.prefix ?? 'operations:';
  const opPrefix = `${prefix}op:`;
  const lockPrefix = `${prefix}lock:`;
  const log = options.log ?? (() => {});
  const forward = options.to === 'op';
  const apply = options.apply ?? false;
  const isRecord = (value: unknown, id: string): value is OperationRecord =>
    Boolean(value) && typeof value === 'object' && (value as OperationRecord).id === id && typeof (value as OperationRecord).status === 'string';

  const keys = (await store.list(forward ? prefix : opPrefix)).filter((key) =>
    forward ? !key.startsWith(opPrefix) && !key.startsWith(lockPrefix) : key.startsWith(opPrefix),
  );
  const idOf = (key: string) => key.slice((forward ? prefix : opPrefix).length);
  const targetKey = (id: string) => (forward ? `${opPrefix}${id}` : `${prefix}${id}`);
  const direction = forward ? '2.0.1 -> op:' : 'op: -> 2.0.1';

  // A rollback is all or nothing: look at every record before writing one.
  if (!forward) {
    const blocked: BlockedRecord[] = [];
    for (const key of keys) {
      const id = idOf(key);
      if (!id.startsWith(SCOPED_PAYMENT_ID_PREFIX)) continue;
      const value = await store.get(key);
      // The scoped key is evidence of an attempt even when the journal
      // cannot tell us its outcome. A legacy reader could charge it again.
      blocked.push(isRecord(value, id)
        ? { key, id, status: value.status, state: blockedState(value) }
        : { key, id, status: 'unknown', state: 'unresolved' });
    }
    if (blocked.length > 0) {
      const count = (state: BlockedState) => blocked.filter((entry) => entry.state === state).length;
      log(`REFUSED: this journal cannot be rolled back to 2.0.1. Nothing was written.`);
      log(`${blocked.length} payment operation(s) were created by this version (${count('settled')} settled, ${count('unresolved')} unresolved, ${count('in-flight')} in flight, ${count('failed')} failed).`);
      log(`2.0.1 keys a payment by the client key alone and cannot represent their provider key, receipt id, unresolved outcome or owner; it would capture the same purchase again.`);
      for (const entry of blocked.slice(0, 20)) log(`  blocked ${entry.key} (status ${entry.status}, ${entry.state})`);
      if (blocked.length > 20) log(`  ... and ${blocked.length - 20} more`);
      log(`Keep running this version (pause payments with the policy if you must stop spending) and fix forward. See docs/operations.md, "Rollback".`);
      return { to: options.to, applied: false, copied: 0, skipped: 0, blocked };
    }
  }

  let copied = 0;
  let skipped = 0;
  for (const key of keys) {
    const id = idOf(key);
    const value = await store.get(key);
    if (!isRecord(value, id)) {
      skipped += 1; // a 2.0.1 creation lock, a downgrade fence or an unrelated value
      continue;
    }
    const existing = await store.get(targetKey(id));
    if (isDowngradeFence(existing)) {
      skipped += 1; // never replace a fence with a record 2.0.1 would act on
      continue;
    }
    if (existing !== undefined) {
      // Keep whichever copy is newer: forward migration must not clobber a
      // record this version already advanced, and rollback must restore a
      // transition made after the cutover.
      const existingAt = typeof (existing as OperationRecord)?.updatedAt === 'string' ? (existing as OperationRecord).updatedAt : '';
      const sourceAt = typeof value.updatedAt === 'string' ? value.updatedAt : '';
      if (!(sourceAt > existingAt)) {
        skipped += 1;
        continue;
      }
    }
    if (apply) await store.set(targetKey(id), forward ? value : forLegacyReader(value));
    copied += 1;
    log(`${apply ? 'copied' : 'would copy'} ${key} -> ${targetKey(id)} (status ${value.status})`);
  }
  log(`${apply ? 'migrated' : 'dry run:'} ${copied} record(s) ${apply ? '' : 'would be '}copied, ${skipped} skipped, direction ${direction}`);
  if (!apply) log('nothing written; re-run with --apply once every instance is stopped');
  return { to: options.to, applied: apply, copied, skipped, blocked: [] };
}

// The CLI owns the connections it opens. Store adapters only borrow them.
interface Drivers {
  redis: {
    createClient(options: { url: string }): {
      connect(): Promise<RedisLike & { quit(): Promise<unknown> }>;
    };
  };
  pg: {
    Pool: new (options: { connectionString: string }) => PostgresLike & { end(): Promise<void> };
  };
}

// Optional drivers come from the operator's project first, then from
// wherever this package is installed.
function loadDriver<K extends keyof Drivers>(name: K): Drivers[K] | undefined {
  for (const from of [join(process.cwd(), 'noop.js'), import.meta.url]) {
    try {
      return createRequire(from)(name);
    } catch {
      // try the next location
    }
  }
  return undefined;
}

class UsageError extends Error {}

async function openStore(values: { store?: string; file?: string; url?: string; 'url-env'?: string }): Promise<{ store: StateStore; close: () => Promise<void> }> {
  if (values.store === 'sqlite') {
    if (!values.file) throw new UsageError('--file is required for sqlite');
    if (!statSync(values.file, { throwIfNoEntry: false })?.isFile()) {
      throw new UsageError('--file must point to an existing SQLite database');
    }
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(values.file);
    return { store: createSqliteStore(db), close: async () => db.close() };
  }
  // --url-env keeps credentials out of the process list and shell history.
  const url = values.url ?? (values['url-env'] ? process.env[values['url-env']] : undefined);
  if (!url) throw new UsageError(`--url or --url-env is required for ${values.store}`);
  if (values.store === 'redis') {
    const redis = loadDriver('redis');
    if (!redis) throw new UsageError("the 'redis' package is not installed");
    const client = await redis.createClient({ url }).connect();
    return { store: createRedisStore(client), close: async () => { await client.quit(); } };
  }
  const pg = loadDriver('pg');
  if (!pg) throw new UsageError("the 'pg' package is not installed");
  const pool = new pg.Pool({ connectionString: url });
  return { store: createPostgresStore(pool), close: async () => { await pool.end(); } };
}

/** The `agentgate operations-migrate` command. Returns the process exit code. */
export async function runOperationsMigrate(
  argv: string[],
  io: { out?: (line: string) => void; err?: (line: string) => void } = {},
): Promise<number> {
  const out = io.out ?? ((line: string) => console.log(line));
  const err = io.err ?? ((line: string) => console.error(line));
  const fail = (message: string): number => {
    err(`operations-migrate: ${message}`);
    return 1;
  };
  let values: { store?: string; file?: string; url?: string; 'url-env'?: string; to?: string; prefix?: string; apply?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        store: { type: 'string' },
        file: { type: 'string' },
        url: { type: 'string' },
        'url-env': { type: 'string' },
        to: { type: 'string' },
        prefix: { type: 'string' },
        apply: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    return fail((error as Error).message);
  }
  if (values.store !== 'sqlite' && values.store !== 'redis' && values.store !== 'postgres') return fail('--store must be sqlite, redis or postgres');
  if (values.to !== 'op' && values.to !== 'legacy') return fail('--to must be op (forward) or legacy (rollback)');

  let opened: { store: StateStore; close: () => Promise<void> };
  try {
    opened = await openStore(values);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message);
    throw error;
  }
  try {
    // A refusal goes to stderr: a caller that only reads stdout still gets the reason with the exit code.
    let refusing = false;
    const result = await migrateOperations(opened.store, {
      to: values.to,
      apply: values.apply,
      prefix: values.prefix,
      log: (line) => {
        refusing ||= line.startsWith('REFUSED');
        (refusing ? err : out)(line);
      },
    });
    return result.blocked.length > 0 ? MIGRATE_REFUSED : 0;
  } finally {
    await opened.close();
  }
}
