/**
 * One durable claim per merchant, purchase and business effect, across protocols.
 * Application code owns the authenticated identity, approval and exact terms.
 * A provider timeout is never evidence of a failed purchase.
 */
import { createHash } from 'node:crypto';
import type { StateStore } from './state.ts';

export interface TransactionIntent {
  merchant: string;
  purchaseId: string;
  effect: string;
  subject: string;
  /** Lowercase SHA-256 digest of all the immutable, approved business terms. */
  termsHash: string;
}

export interface TransactionContext {
  /** Stable provider idempotency key. */
  key: string;
  /** Original dispatch adapter, even when another route asks for recovery. */
  route: string;
}

export type TransactionResolution =
  | { status: 'succeeded'; reference: string }
  | { status: 'failed' | 'cancelled' | 'unknown'; reference?: never };

export interface TransactionRecord extends TransactionContext {
  binding: string;
  status: 'running' | TransactionResolution['status'];
  /** Opaque receipt reference. Never store a payment credential here. */
  reference: string;
}

export type TransactionCode = 'invalid' | 'forbidden' | 'conflict' | 'missing' | 'store' | 'inconsistent';

export class TransactionError extends Error {
  readonly code: TransactionCode;
  constructor(code: TransactionCode) {
    super('Transaction ' + code);
    this.name = 'TransactionError';
    this.code = code;
  }
}

export type TransactionAuthorization = () => boolean | Promise<boolean>;
export type TransactionAction = (context: TransactionContext) => TransactionResolution | Promise<TransactionResolution>;

/** Only conditional writes are used. No TTL or automatic takeover. */
export type TransactionStore = Pick<StateStore, 'get' | 'add' | 'compareAndSet'>;

function opaque(x: unknown): x is string {
  return typeof x === 'string' && x.length >= 1 && x.length <= 256 && !/[^!-~]/.test(x);
}
function label(x: unknown): x is string {
  return opaque(x) && x.length <= 64 && !/[^a-zA-Z0-9._:/-]/.test(x);
}
function digest(...fields: string[]): string {
  return createHash('sha256').update(fields.join('\n')).digest('hex');
}

/**
 * Build the proposed row for use inside a merchant database transaction.
 * This pure helper alone neither authorizes nor claims anything. Insert only
 * if absent. Existing rows require an exact key and binding match.
 */
export function transactionClaim(intent: TransactionIntent, route: string): TransactionRecord {
  const { merchant, purchaseId, effect, subject, termsHash } = intent ?? {};
  if (!opaque(merchant) || !opaque(purchaseId) || !label(effect) || !opaque(subject) ||
      !opaque(termsHash) || !/^[a-f0-9]{64}$/.test(termsHash) || !label(route)) {
    throw new TransactionError('invalid');
  }
  const key = 'agt1_' + digest('agentgate/transaction/v1', merchant, purchaseId, effect);
  const binding = digest('agentgate/binding/v1', key, subject, termsHash);
  return { key, binding, route, status: 'running', reference: '' };
}

async function permitted(check: TransactionAuthorization): Promise<void> {
  try { if (await check() === true) return; } catch { /* deny */ }
  throw new TransactionError('forbidden');
}
async function stored<T>(op: () => Promise<T>): Promise<T> {
  try { return await op(); } catch { throw new TransactionError('store'); }
}
function pending(row: TransactionRecord): boolean {
  return row.status === 'running' || row.status === 'unknown';
}
function decoded(value: unknown, claim: TransactionRecord): TransactionRecord {
  const row = value as TransactionRecord;
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 5 ||
      row.key !== claim.key || !label(row.route) || !opaque(row.binding) || !/^[a-f0-9]{64}$/.test(row.binding) ||
      !(pending(row) || row.status === 'succeeded' || row.status === 'cancelled' || row.status === 'failed') ||
      (row.status === 'succeeded' ? !opaque(row.reference) : row.reference !== '')) throw new TransactionError('store');
  if (row.binding !== claim.binding) throw new TransactionError('conflict');
  return { ...row };
}

async function resolve(action: TransactionAction, row: TransactionRecord): Promise<TransactionRecord> {
  try {
    const { status, reference } = await action({ key: row.key, route: row.route });
    if (status === 'succeeded' && opaque(reference)) return { ...row, status, reference };
    if ((status === 'failed' || status === 'cancelled') && reference === undefined) return { ...row, status };
  } catch { /* a lost or malformed response cannot authorize another dispatch */ }
  return { ...row, status: 'unknown' };
}

/** Atomic admission with explicit, lookup-only recovery for ambiguous outcomes. */
export class TransactionJournal {
  private readonly store: Required<TransactionStore>;

  constructor(store: TransactionStore) {
    if (typeof store?.get !== 'function' || typeof store.add !== 'function' || typeof store.compareAndSet !== 'function') {
      throw new TransactionError('store');
    }
    this.store = store as Required<TransactionStore>;
  }

  private async read(claim: TransactionRecord): Promise<TransactionRecord> {
    const row = await stored(() => this.store.get('transactions:v1:' + claim.key));
    if (row === undefined) throw new TransactionError('missing');
    return decoded(row, claim);
  }

  private async finish(row: TransactionRecord, next: TransactionRecord): Promise<TransactionRecord> {
    // Only running -> unknown -> terminal or running -> terminal. A lookup
    // can race a live worker. Never overwrite a conflicting terminal result.
    for (let i = 0; i < 2; i++) {
      if (row.route !== next.route) throw new TransactionError('inconsistent');
      if (!pending(row)) {
        if (!pending(next) && (row.status !== next.status || row.reference !== next.reference)) {
          throw new TransactionError('inconsistent');
        }
        return row;
      }
      if (row.status === next.status) return row;
      const won = await stored(() => this.store.compareAndSet('transactions:v1:' + row.key, row, next));
      if (won === true) return { ...next };
      if (won !== false) throw new TransactionError('store');
      row = await this.read(row);
    }
    if (row.route === next.route && row.status === next.status && row.reference === next.reference) return row;
    throw new TransactionError('inconsistent');
  }

  /** Reauthorize even on retries. Only the successful atomic insert dispatches. */
  async execute(intent: TransactionIntent, route: string, authorize: TransactionAuthorization,
    dispatch: TransactionAction): Promise<TransactionRecord> {
    const claim = transactionClaim(intent, route);
    if (typeof dispatch !== 'function') throw new TransactionError('invalid');
    await permitted(authorize);
    const won = await stored(() => this.store.add('transactions:v1:' + claim.key, claim));
    if (won === false) return this.read(claim);
    if (won !== true) throw new TransactionError('store');
    return this.finish(claim, await resolve(dispatch, claim));
  }

  /** Read a claim without dispatching or contacting a provider. */
  async inspect(intent: TransactionIntent, authorize: TransactionAuthorization): Promise<TransactionRecord> {
    const claim = transactionClaim(intent, 'inspect');
    await permitted(authorize);
    return this.read(claim);
  }

  /** Use authoritative evidence only. Pending or absent provider evidence stays unresolved. */
  async recover(intent: TransactionIntent, authorize: TransactionAuthorization,
    lookup: TransactionAction): Promise<TransactionRecord> {
    if (typeof lookup !== 'function') throw new TransactionError('invalid');
    const row = await this.inspect(intent, authorize);
    if (!pending(row)) return row;
    const next = await resolve(lookup, row);
    return pending(next) ? this.read(row) : this.finish(row, next);
  }
}
