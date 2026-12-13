// ── Payments: deterministic sandbox method (for offline development) ─
//
// SIMULATED. This method never settles real money: it keeps an in-process
// ledger that tests and demos can inspect. It is honest about it
// (simulated: true) and its receipts are never presented as settlement.
//
// It exists so the whole flow - challenge, authorization, dispatch,
// idempotency, dropped responses, reconciliation - can run offline and
// deterministically. Hosts wire their real processor through the same
// PaymentMethod contract.

import type { AdapterCapabilities, PaymentMethod } from './contracts.ts';
import type { Money } from './money.ts';

export type SandboxBehavior =
  /** Normal: record and return a reference. */
  | 'capture'
  /** Commit the payment, then throw - a lost response after the fact. */
  | 'commit-then-drop'
  /** Fail before doing anything - a definitive failure. */
  | 'fail-before'
  /** Maybe did something, maybe not - an ambiguous failure. */
  | 'fail-ambiguous';

export interface SandboxLedgerEntry {
  idempotencyKey: string;
  operationId: string;
  amount: Money;
  payee: string;
  providerReference: string;
  state: 'authorized' | 'captured' | 'failed';
}

export class SandboxMethod implements PaymentMethod {
  readonly handlerId: string;
  readonly idempotent = true;
  /** Every dispatch, in order - tests assert counts on this. */
  readonly dispatches: { idempotencyKey: string; amount: Money }[] = [];
  /** The authoritative ledger: one entry per idempotency key. */
  readonly ledger = new Map<string, SandboxLedgerEntry>();
  private readonly behaviors: SandboxBehavior[];
  private sequence = 0;
  private readonly simulated: boolean;

  constructor(options: { handlerId?: string; behaviors?: SandboxBehavior[]; simulated?: boolean } = {}) {
    this.handlerId = options.handlerId ?? 'sandbox-handler';
    this.behaviors = [...(options.behaviors ?? [])];
    this.simulated = options.simulated ?? true;
  }

  capabilities(): AdapterCapabilities {
    return { name: 'sandbox', versions: ['1'], operations: ['dispatch', 'status'], simulated: this.simulated };
  }

  /** Number of captures actually recorded - the downstream count. */
  get captures(): number {
    return [...this.ledger.values()].filter((entry) => entry.state === 'captured').length;
  }

  async dispatch(input: { operationId: string; idempotencyKey: string; amount: Money; payee: string; handlerId: string }): Promise<{ ok: true; providerReference: string; status: 'authorized' | 'captured' } | { ok: false; definitive: boolean; reason: string }> {
    this.dispatches.push({ idempotencyKey: input.idempotencyKey, amount: input.amount });
    // The provider dedupes under the idempotency key: a repeated dispatch
    // returns the SAME reference and never a second effect.
    const existing = this.ledger.get(input.idempotencyKey);
    if (existing) return existing.state === 'failed'
      ? { ok: false, definitive: true, reason: 'previously failed' }
      : { ok: true, providerReference: existing.providerReference, status: existing.state };
    const behavior = this.behaviors.shift() ?? 'capture';
    if (behavior === 'fail-before') return { ok: false, definitive: true, reason: 'sandbox: declined before processing' };
    if (behavior === 'fail-ambiguous') return { ok: false, definitive: false, reason: 'sandbox: connection lost, outcome unknown' };
    this.sequence += 1;
    const providerReference = `sbx_${this.sequence}`;
    this.ledger.set(input.idempotencyKey, {
      idempotencyKey: input.idempotencyKey,
      operationId: input.operationId,
      amount: input.amount,
      payee: input.payee,
      providerReference,
      state: 'captured',
    });
    if (behavior === 'commit-then-drop') throw new Error('sandbox: response dropped after commit');
    return { ok: true, providerReference, status: 'captured' };
  }

  async status(input: { idempotencyKey: string; providerReference?: string }): Promise<{ state: 'authorized' | 'captured' | 'failed' | 'refunded' | 'unknown'; amount?: Money; detail?: string }> {
    const entry = this.ledger.get(input.idempotencyKey);
    if (!entry) return { state: 'unknown', detail: 'no record for that idempotency key' };
    return { state: entry.state, amount: entry.amount };
  }
}
