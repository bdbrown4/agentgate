// ── Payments: the orchestration engine (P0) ─────────────────────────
//
// One engine that wires the gateway's existing building blocks to real
// payment decisions, so policy, approval, budget and journal are enforced
// in the same path - not in demos that instantiate independent helpers.
//
// The rules it enforces (each one is tested):
//   - deny/paused policy stops everything before a reservation or dispatch;
//   - an approval must exist and cover the exact immutable terms
//     (fingerprint) for the authenticated principal - a token, link or
//     client-supplied "paid" flag never does;
//   - budget is reserved before dispatch and settled/released exactly once;
//   - one idempotency key per business action: same key + same terms
//     returns the recorded outcome; same key + changed terms fails;
//   - a lost response is 'unknown', reconciled against provider evidence,
//     never blindly retried;
//   - receipts are per-principal and contain no mandates or credentials;
//   - a replay returns the exact provider outcome that was recorded
//     (authorized, captured, refunded) - a capture is never invented.

import { createHash, randomUUID } from 'node:crypto';
import { interruptPayment, OperationTransitionError, type OperationJournal, type OperationRecord } from '../operations.ts';
import type { ApprovalGate } from '../approval.ts';
import { hashArguments, stableStringify } from '../approval.ts';
import type { PolicyRule, ToolPolicy } from '../policy.ts';
import type { StateStore } from '../state.ts';
import type { Principal } from '../types.ts';
import {
  SpendBudget, BudgetExceededError, InactiveReservationError, releaseInterruptedHold,
  type Reservation, type ReservationTerms,
} from './budget.ts';
import type { PaymentHost, PaymentMethod, PaymentReceipt, TermsFingerprintInput } from './contracts.ts';
import { assertMoney, moneyToJSON, type Money } from './money.ts';
import type { Ap2Verifier } from './ap2.ts';
import { readDispatchResult, readPaymentStatus, type ConfirmedDispatch } from './evidence.ts';

/**
 * Id prefix of an owner-scoped payment operation. 2.0.1 has no such ids and
 * cannot represent one, which is why a journal holding them is never rolled
 * back (see operations-migrate.ts).
 */
export const SCOPED_PAYMENT_ID_PREFIX = 'pay2:';

/** Canonical immutable-terms fingerprint: any change produces a new hash. */
export function termsFingerprint(input: TermsFingerprintInput): string {
  const total = assertMoney(input.total);
  const canonical = {
    merchant: input.merchant,
    action: input.action,
    items: input.items.map((item) => ({ id: item.id, quantity: item.quantity, unit: moneyToJSON(assertMoney(item.unit)) })),
    total: moneyToJSON(total),
    currency: input.currency,
    expiresAt: input.expiresAt ?? null,
    method: input.method ?? null,
    metadata: input.metadata ?? {},
  };
  return createHash('sha256').update(stableStringify(canonical)).digest('hex');
}

export type PaymentOutcome =
  | { result: 'paid'; receipt: PaymentReceipt }
  | { result: 'already-paid'; receipt: PaymentReceipt }
  | { result: 'needs-approval'; approvalId: string; approvalUrl: string; fingerprint: string }
  | { result: 'needs-reconcile'; operationId: string; note: string }
  | { result: 'declined'; note: string }
  | { result: 'failed'; note: string; definitive: boolean };

export interface PayInput {
  principal: Principal;
  /** Business action, e.g. 'checkout:complete' or 'tool:widget'. */
  action: string;
  merchant: string;
  items: { id: string; quantity: number; unit: Money }[];
  total: Money;
  /** Stable scoped key: the SAME key for every entry point of one action. */
  idempotencyKey: string;
  /** The tool name the journal and policy key on. */
  tool: string;
  method?: string;
  description?: string;
  expiresAt?: string;
  /**
   * AP2 v0.2 authority evidence. Required (fail closed) when the engine is
   * configured with an AP2 verifier: a token or link never authorizes alone.
   */
  mandates?: {
    checkout: string;
    payment: string;
    checkoutJwt: string;
    openCheckout?: string[];
    openPayment?: string[];
  };
}

export interface PaymentsEngineOptions {
  /** Shared state: the same store the gateway uses. Keeps terms for reconcile. */
  store: StateStore;
  journal: OperationJournal;
  host: PaymentHost;
  policy?: ToolPolicy;
  approvals?: ApprovalGate;
  budget?: SpendBudget;
  /** When set, every payment must present AP2 mandates that verify. */
  ap2?: Ap2Verifier;
  now?: () => number;
}
interface ConsentMarker {
  operationId?: string;
  attempt?: number;
  at?: number;
  status?: 'released';
  owner?: string;
}


interface StoredTerms {
  merchant: string;
  total: Money;
  fingerprint: string;
  /** The method that dispatched, so reconciliation uses the original route. */
  method?: string | null;
  providerReference?: string;
  /** The key sent to the provider; absent on 2.0.1 records (derived then). */
  providerKey?: string;
  /** The client's original key, for support and reconciliation notes. */
  idempotencyKey?: string;
  ap2?: { checkoutReceipt: string; paymentReceipt: string; checkoutHash: string; openClaimHashes?: string[] };
}

/**
 * The exact provider outcome of a settled operation, kept by the engine
 * itself (no TTL) so a replay never depends on the host's receipt store.
 */
interface StoredOutcome {
  receipt: PaymentReceipt;
  /** The key the provider saw and the method that dispatched. */
  providerKey: string;
  method?: string | null;
}

async function verifyMandates(
  verifier: Ap2Verifier,
  mandates: NonNullable<PayInput['mandates']>,
  items: PayInput['items'],
  total: Money,
): Promise<NonNullable<StoredTerms['ap2']>> {
  const checkout = await verifier.verifyCheckoutMandate(mandates.checkout, {
    checkoutJwt: mandates.checkoutJwt,
    expected: { merchantId: verifier.options.merchant.id, total, lineItems: items },
    openMandates: mandates.openCheckout,
  });
  const payment = await verifier.verifyPaymentMandate(mandates.payment, {
    checkoutHash: checkout.checkoutHash,
    payee: verifier.options.merchant,
    amount: total,
    openCheckoutHashes: checkout.openCheckoutHashes,
    openMandates: mandates.openPayment,
  });
  return {
    checkoutReceipt: checkout.receipt, paymentReceipt: payment.receipt, checkoutHash: checkout.checkoutHash,
    openClaimHashes: [...checkout.openClaimHashes, ...payment.openClaimHashes],
  };
}

interface PaymentAttempt {
  claim: OperationRecord;
  method: PaymentMethod;
  // A new dispatch always has a provider key and route. A record recovered
  // from an earlier release can legitimately be missing either one.
  terms: StoredTerms & { method: string; providerKey: string };
}

export class PaymentsEngine {
  readonly host: PaymentHost;
  private readonly store: StateStore;
  private readonly policy?: ToolPolicy;
  private readonly approvals?: ApprovalGate;
  private readonly journal: OperationJournal;
  private readonly budget?: SpendBudget;
  private readonly ap2?: Ap2Verifier;
  private readonly now: () => number;

  constructor(options: PaymentsEngineOptions) {
    this.host = options.host;
    this.store = options.store;
    this.policy = options.policy;
    this.approvals = options.approvals;
    this.journal = options.journal;
    this.budget = options.budget;
    this.ap2 = options.ap2;
    this.now = options.now ?? Date.now;
  }

  private termsKey(operationId: string): string {
    return `payments:engine:terms:${operationId}`;
  }

  private async terms(operationId: string): Promise<StoredTerms | undefined> {
    return this.store.get<StoredTerms>(this.termsKey(operationId));
  }

  private async expireSettledTerms(id: string, terms: StoredTerms): Promise<void> {
    // Expiry is housekeeping after a durable success. A lost write may
    // retain evidence for longer but cannot turn a paid order into a retry.
    try {
      await this.store.compareAndSet?.(this.termsKey(id), terms, terms, 86_400);
    } catch {
      // Leave the original record intact if the store cannot set the TTL.
    }
  }

  private outcomeKey(operationId: string): string {
    return `payments:engine:outcome:${operationId}`;
  }

  private async saveOutcome(receipt: PaymentReceipt, providerKey: string, method: string | null | undefined): Promise<void> {
    const outcome: StoredOutcome = { receipt, providerKey, method: method ?? null };
    await this.store.set(this.outcomeKey(receipt.operationId), outcome);
  }

  /** The key the provider saw for an operation whose terms are gone. */
  private derivedProviderKey(operationId: string): string {
    // 2.0.1 sent the raw client key (`pay:<key>`); scoped operations send their id.
    return operationId.startsWith('pay:') ? operationId.slice('pay:'.length) : operationId;
  }

  /**
   * Prefer the recorded provider outcome. Either store may have learned
   * about a refund or failure first, so a stale success cannot override it.
   */
  async receipt(operationId: string): Promise<PaymentReceipt | undefined> {
    const recorded = (await this.store.get<StoredOutcome>(this.outcomeKey(operationId)))?.receipt;
    if (recorded && recorded.status !== 'authorized' && recorded.status !== 'captured') return recorded;
    const archived = await this.host.receipts?.get(operationId);
    if (archived && archived.status !== 'authorized' && archived.status !== 'captured') return archived;
    return recorded ?? archived;
  }

  /**
   * Rebuild the outcome of a settled operation from authoritative provider
   * evidence and record it. Read-only at the provider: it asks for status
   * and never dispatches. Undefined when the provider cannot say.
   */
  private async recoverOutcome(record: OperationRecord, basis: { payee: string; total: Money; method?: string | null }): Promise<PaymentReceipt | undefined> {
    const stored = await this.terms(record.id);
    const prior = await this.store.get<StoredOutcome>(this.outcomeKey(record.id));
    const providerKey = prior?.providerKey ?? stored?.providerKey ?? this.derivedProviderKey(record.id);
    const methodName = prior?.method ?? stored?.method ?? basis.method ?? undefined;
    const providerReference = stored?.providerReference ?? prior?.receipt.providerReference ?? record.resultRef;
    const proof = await this.method(methodName ?? undefined).status({ idempotencyKey: providerKey, providerReference });
    const state = readPaymentStatus(proof, stored?.total ?? basis.total);
    if (state.state === 'unknown') return undefined;
    const receipt: PaymentReceipt = {
      operationId: record.id,
      principalId: record.principalId,
      status: state.state,
      payee: stored?.merchant ?? basis.payee,
      total: state.amount ?? stored?.total ?? basis.total,
      at: new Date(this.now()).toISOString(),
      nextAction: 'Reconciled from provider evidence.',
      supportReference: record.id,
      providerReference,
    };
    await this.saveOutcome(receipt, providerKey, methodName ?? null);
    return receipt;
  }

  /**
   * The trusted identity scope of an operation: the authenticated principal
   * plus the gateway's configured merchant (tenant) identity. Never a
   * client-supplied owner or merchant id, and never the payee - a changed
   * payee must be a conflict on the same operation, not a second payment.
   */
  private operationScope(input: PayInput): string {
    const tenant = this.ap2?.options.merchant.id ?? null;
    return createHash('sha256')
      .update(JSON.stringify(['agentgate.payments.v2', input.principal.id, tenant]))
      .digest('hex').slice(0, 16);
  }

  private scopedOperationId(input: PayInput): string {
    return `${SCOPED_PAYMENT_ID_PREFIX}${this.operationScope(input)}:${encodeURIComponent(input.idempotencyKey)}`;
  }

  /**
   * Resolve which operation this request owns.
   *
   * 2.0.1 keyed operations by the client key alone (`pay:<key>`), so two
   * independent callers reusing one key collided: one could receive the
   * other's outcome, or be refused because of it. New operations are scoped
   * by trusted identity (`pay2:<scope>:<key>`), a namespace no legacy id can
   * occupy. A 2.0.1 record is adopted only by the SAME owner, keeping its id
   * canonical so its receipt and provider-side dedupe still match; another
   * owner gets their own operation. When both a legacy and a scoped record
   * exist for one owner (e.g. after an upgrade from 2.0.1), the outcome is
   * ambiguous and is reported for reconciliation rather than guessed.
   */
  private async resolveOperation(input: PayInput): Promise<{ operationId: string; providerKey: string; ambiguous?: boolean }> {
    const scoped = this.scopedOperationId(input);
    const legacyId = `pay:${input.idempotencyKey}`;
    const legacy = await this.journal.get(legacyId);
    if (legacy && legacy.principalId === input.principal.id) {
      if (await this.journal.get(scoped)) return { operationId: legacyId, providerKey: input.idempotencyKey, ambiguous: true };
      return { operationId: legacyId, providerKey: input.idempotencyKey };
    }
    return { operationId: scoped, providerKey: scoped };
  }

  /** The configured method, or a refusal naming what is supported. */
  method(name?: string): PaymentMethod {
    const methods = this.host.methods ?? [];
    if (methods.length === 0) throw new Error('No payment method is configured on this host');
    if (name) {
      const found = methods.find((method) => method.capabilities().name === name);
      if (!found) throw new Error(`Unsupported payment method '${name}' (configured: ${methods.map((m) => m.capabilities().name).join(', ') || 'none'})`);
      return found;
    }
    return methods[0];
  }

  fingerprint(input: PayInput): string {
    return termsFingerprint({
      merchant: input.merchant,
      action: input.action,
      items: input.items,
      total: input.total,
      currency: input.total.format.code,
      expiresAt: input.expiresAt,
      method: input.method,
    });
  }

  /**
   * The one payment entry point. Everything above (HTTP, MCP, A2A, browser)
   * funnels here so the rules cannot be bypassed by choosing a surface.
   */
  /** Whether this engine verifies AP2 mandates (never bypassed by a surface). */
  get requiresAp2(): boolean { return this.ap2 !== undefined; }

  private async replay(record: OperationRecord, input: PayInput, total: Money): Promise<PaymentOutcome | undefined> {
    const operationId = record.id;
    if (record.status === 'succeeded' || record.status === 'reconciled') {
      // A reconciliation is only a paid outcome when it concluded success.
      // A confirmed failure is final (no paid receipt, no new payment), and
      // an inconclusive record stays unresolved instead of being reported
      // as captured - the provider's answer must not be overwritten by a
      // synthetic receipt.
      if (record.status === 'reconciled' && record.reconciledAs === 'failed') {
        return { result: 'failed', note: `This payment failed definitively at the provider (reconciled)${record.error ? `: ${record.error}` : ''}. Start a new operation with a new idempotency key.`, definitive: true };
      }
      if (record.status === 'reconciled' && record.reconciledAs !== 'succeeded') {
        return { result: 'needs-reconcile', operationId, note: 'This payment was reconciled without a definite outcome; check the provider before paying again' };
      }
      // The recorded provider outcome, exactly: the host's receipt, else the
      // engine's own record, else the provider's current answer. When none of
      // them can say, the outcome is unresolved - a capture is never invented
      // (the provider may only have authorized, or may have refunded since).
      let receipt = await this.receipt(operationId);
      if (!receipt) {
        receipt = await this.recoverOutcome(record, { payee: input.merchant, total, method: input.method }).catch(() => undefined);
      }
      if (!receipt || !['authorized', 'captured', 'refunded', 'failed'].includes(receipt.status)) {
        return { result: 'needs-reconcile', operationId, note: 'This payment completed, but its receipt is unavailable and the provider could not confirm the outcome; reconcile against the provider before paying again' };
      }
      if (receipt.status === 'failed') {
        return { result: 'failed', note: 'The provider reports that this payment failed after it was accepted. Start a new operation with a new idempotency key.', definitive: true };
      }
      return { result: 'already-paid', receipt };
    }
    if (record.status === 'unknown') {
      return { result: 'needs-reconcile', operationId, note: 'A previous attempt has an unknown outcome; reconcile against the provider before paying again' };
    }
    if (record.status === 'cancelled') {
      if (record.cancelledFrom === 'running') {
        return { result: 'needs-reconcile', operationId, note: 'This payment was cancelled in flight. Check the provider before paying again.' };
      }
      return { result: 'declined', note: 'This payment was cancelled' };
    }
    if (record.status === 'failed') {
      // Definitive: never re-dispatch under the same key, and never consume an
      // approval for an operation that can no longer run.
      return { result: 'failed', note: `This payment already failed definitively${record.error ? `: ${record.error}` : ''}. Start a new operation with a new idempotency key.`, definitive: true };
    }
    if (record.status === 'running') {
      return { result: 'needs-reconcile', operationId, note: 'Another worker is processing this payment' };
    }
    return undefined;
  }

  // Retry only durable state transitions. A provider call is never replayed
  // when the journal loses a reply. A second reconciler can observe the winner.
  private async persist(id: string, status: OperationRecord['status'], write: () => Promise<OperationRecord>, as?: 'succeeded' | 'failed'): Promise<void> {
    for (const delay of [0, 20, 80, 200, 500, 1000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await write();
        return;
      } catch (error) {
        const saved = await this.journal.get(id).catch(() => undefined);
        if (saved?.status === status && (!as || as === saved.reconciledAs)) return;
        if (error instanceof OperationTransitionError || delay === 1000) throw error;
      }
    }
  }

  // Only repeat idempotent storage of a known result. Never redispatch the
  // charge, or invoke application callbacks, to recover a missing write.
  private async recordEvidence(write: () => Promise<void>): Promise<void> {
    for (const delay of [0, 25, 100, 250]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try { await write(); return; }
      catch (error) { if (delay === 250) throw error; }
    }
  }

  private async releaseHold(hold: string | ReservationTerms | undefined, via: 'release' | 'reconcile' = 'release'): Promise<void> {
    const budget = this.budget;
    if (!budget || hold === undefined) return;
    try {
      await this.recordEvidence(async () => {
        try {
          if (typeof hold !== 'string') await budget[releaseInterruptedHold](hold);
          else if (via === 'reconcile') await budget.reconcile(hold, 'released');
          else await budget.release(hold);
        } catch (error) {
          if (!(error instanceof InactiveReservationError)) throw error;
        }
      });
    } catch {
      // A persistent store outage must leave the hold counted. Preserve the
      // payment's original result or exception and never retry dispatch.
    }
  }

  private async settle(record: OperationRecord, amount: Money): Promise<void> {
    if (!this.budget) return;
    for (const delay of [0, 25, 100, 250, 500]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await this.budget.recordSettlement({ id: `${record.id}:${record.attempt}`, principalId: record.principalId, operationId: record.id, amount });
        return;
      } catch (error) {
        if (error instanceof BudgetExceededError || delay === 500) throw error;
      }
    }
  }

  private consentKeys(ap2?: StoredTerms['ap2']): string[] {
    if (!ap2) return [];
    const hashes = [...new Set(ap2.openClaimHashes ?? [])].sort();
    return [`payments:ap2:consent:${ap2.checkoutHash}`, ...hashes.map(h => `payments:ap2:open:${h}`)];
  }

  /** Claim only after winning the journal attempt. Different disclosures of
   * one grant all use its signed issuer digest, so a new checkout cannot
   * reuse that authorization. The receipt store is not a replay barrier. */
  private async claimConsents(record: OperationRecord, ap2: StoredTerms['ap2']): Promise<boolean> {
    for (const key of this.consentKeys(ap2)) {
      const marker = { operationId: record.id, attempt: record.attempt, at: this.now() };
      const current = await this.store.get<ConsentMarker>(key);
      // Legacy releases expire after 60 seconds. A CAS would preserve that
      // deadline on the new claim, so wait for an untagged release to expire.
      if (current?.status === 'released') {
        if (typeof current.owner !== 'string' || !current.owner) return false;
      } else if (current && current.operationId !== record.id) {
        return false;
      }
      // An older record without attempt is bound to this operation already.
      const won = current
        ? await this.store.compareAndSet!<ConsentMarker>(key, current, marker)
        : await this.store.add!(key, marker);
      if (!won) return false;
    }
    return true;
  }

  /** Never release on an ambiguous provider result or by operation id alone.
   * A later attempt can already own the same mandate during reconciliation. */
  private async releaseConsents(record: OperationRecord, ap2: StoredTerms['ap2']): Promise<void> {
    if (!this.store.compareAndSet) return;
    for (const key of this.consentKeys(ap2)) {
      for (const delay of [0, 25, 100]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        try {
          const owner = await this.store.get<ConsentMarker>(key);
          if (!owner || owner.operationId !== record.id || owner.attempt !== record.attempt) break;
          const released = { status: 'released' as const, owner: randomUUID() };
          if (await this.store.compareAndSet<ConsentMarker>(key, owner, released)) break;
        } catch {
          // Failing closed may strand a grant. It cannot permit a second debit.
        }
      }
    }
  }

  /** Check an interrupted merchant operation without dispatching or granting approval. */
  async attemptState(input: PayInput): Promise<'unpaid' | 'failed' | 'in-progress'> {
    const { operationId, ambiguous } = await this.resolveOperation(input);
    if (ambiguous) return 'in-progress';
    const row = await this.journal.get(operationId);
    if (!row) return 'unpaid';
    if (row.principalId !== input.principal.id || row.tool !== input.tool) return 'in-progress';
    if (row.status === 'failed' || row.status === 'reconciled' && row.reconciledAs === 'failed' ||
        row.status === 'cancelled' && row.cancelledFrom !== 'running') return 'failed';
    return row.status === 'pending' ? 'unpaid' : 'in-progress';
  }

  async pay(input: PayInput): Promise<PaymentOutcome> {
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || [...input.idempotencyKey].length > 255) throw new Error('A payment needs a stable idempotency key');
    const total = assertMoney(input.total);
    const fingerprint = this.fingerprint(input);
    const { operationId, providerKey, ambiguous } = await this.resolveOperation(input);
    if (ambiguous) {
      return { result: 'needs-reconcile', operationId, note: 'Both a 2.0.1 and a scoped record exist for this key and owner; reconcile against the provider before paying again' };
    }

    const args = { action: input.action, merchant: input.merchant, total: moneyToJSON(total), fingerprint };
    const previous = await this.journal.get(operationId);
    if (previous) {
      if (previous.principalId !== input.principal.id || previous.tool !== input.tool || previous.argsHash !== hashArguments(args)) {
        return { result: 'declined', note: 'This idempotency key was already used with different terms' };
      }
      // Retrieving a matching outcome needs no new grant or fresh mandate.
      // Pending records always proceed through the complete authorization path.
      const replay = await this.replay(previous, input, total);
      if (replay) return replay;
    }

    let policyRule: PolicyRule | undefined;
    if (this.policy) {
      const decision = this.policy.decide(input.tool, input.principal);
      policyRule = decision.rule;
      if (decision.effect === 'deny') {
        return { result: 'declined', note: `Policy ${decision.reason}: no payment was attempted` };
      }
      // 'ask' without anywhere to ask is a refusal, not a pass.
      if (decision.effect === 'ask' && !this.approvals) {
        return { result: 'declined', note: `Policy ${decision.reason}: a human approval is required but no approval channel is configured` };
      }
    }

    // Invalid authority must leave the key available for corrected mandates.
    let ap2Evidence: StoredTerms['ap2'];
    if (this.ap2) {
      const mandates = input.mandates;
      if (!mandates) return { result: 'declined', note: 'AP2: fresh Checkout and Payment Mandates are required for this payment' };
      try {
        ap2Evidence = await verifyMandates(this.ap2, mandates, input.items, total);
      } catch (error) {
        return { result: 'declined', note: `AP2: ${error instanceof Error ? error.message : "mandate verification failed"}` };
      }
    }

    const method = this.method(input.method);
    const methodName = method.capabilities().name;
    if (ap2Evidence && (!this.store.add || !this.store.compareAndSet)) {
      return { result: 'declined', note: 'AP2: the state store needs atomic add and compareAndSet for single-use consent' };
    }

    // A rolled-back 2.0.1 worker must see the legacy key as already used.
    if (operationId !== `pay:${input.idempotencyKey}`) await this.journal.fenceLegacyId(`pay:${input.idempotencyKey}`);

    let record: OperationRecord;
    try {
      ({ record } = await this.journal.begin({ id: operationId, tool: input.tool, args, principal: input.principal, upstreamIdempotent: method.idempotent === true }));
    } catch (error) {
      if (error instanceof Error && error.name === 'OperationConflictError') {
        // Same key, different terms: never a second payment.
        return { result: 'declined', note: `Idempotency key '${input.idempotencyKey}' was already used with different terms` };
      }
      throw error;
    }

    const repeated = await this.replay(record, input, total);
    if (repeated) return repeated;

    if (this.approvals) {
      // Payments always demand an identified, independent human grant.
      const approval = await this.approvals.check(input.principal, input.tool, args, { independent: true });
      if (approval.kind === 'pending') {
        return { result: 'needs-approval', approvalId: approval.id, approvalUrl: approval.url, fingerprint };
      }
      if (approval.kind === 'denied') {
        await this.persist(operationId, 'failed', () => this.journal.fail(operationId, 'approval denied'));
        return { result: 'declined', note: 'The payment was denied' };
      }
    }

    // Win the claim before touching any shared reservation.
    let claim: OperationRecord;
    try {
      claim = await this.journal.start(operationId);
    } catch (error) {
      if (!(error instanceof OperationTransitionError)) throw error;
      return { result: 'needs-reconcile', operationId, note: 'Another worker is processing this payment' };
    }
    const terms = {
      merchant: input.merchant, total, fingerprint, method: methodName, providerKey,
      idempotencyKey: input.idempotencyKey, ap2: ap2Evidence,
    };
    return this.prepareDispatch({ claim, method, terms }, input, policyRule);
  }

  private async prepareDispatch(
    attempt: PaymentAttempt,
    input: PayInput,
    policyRule: PolicyRule | undefined,
  ): Promise<PaymentOutcome> {
    const { claim, terms } = attempt;
    const { id: operationId } = claim;
    const { total, ap2: ap2Evidence } = terms;
    let requested: ReservationTerms | undefined;
    let reservation: Reservation | undefined;
    try {
      // Keep terms for the lifetime of an unresolved operation. Recovery
      // may need the original provider key long after a client disconnect.
      await this.store.set(this.termsKey(operationId), terms);
      if (this.budget) {
        requested = { id: `${operationId}:${claim.attempt}`, principalId: input.principal.id, operationId, amount: total };
        reservation = await this.budget.reserve(requested);
      }
      if (!await this.claimConsents(claim, ap2Evidence)) {
        await this.releaseConsents(claim, ap2Evidence);
        await this.releaseHold(reservation?.id);
        await this.persist(operationId, 'failed', () => this.journal.fail(operationId, 'AP2 consent already used'));
        return { result: 'declined', note: 'AP2: this signed consent was already redeemed; present fresh mandates' };
      }
      // A caller can cancel while consent and budget writes are in flight.
      // Check the exact claim before consuming a use or reaching the provider.
      const current = await this.journal.get(operationId);
      if (current?.status !== 'running' || current.claimToken !== claim.claimToken) {
        if (current?.status === 'cancelled' && current.attempt === claim.attempt) {
          await this.releaseConsents(claim, ap2Evidence);
          await this.releaseHold(reservation?.id);
        }
        return { result: 'needs-reconcile', operationId, note: 'The operation changed before dispatch. Check its status.' };
      }
    } catch (error) {
      await this.releaseConsents(claim, ap2Evidence);
      if (error instanceof BudgetExceededError) {
        await this.persist(operationId, 'failed', () => this.journal.fail(operationId, `budget: ${error.message}`));
        return { result: 'declined', note: `Spend limit reached: ${error.message}` };
      }
      // reserve() may have saved a hold before the response was lost. Check
      // its terms inside the release CAS before making the attempt retryable.
      await this.releaseHold(requested);
      await this.journal[interruptPayment](claim, false);
      throw error;
    }

    // Consume the winning rule after the last wait. Another request may
    // have exhausted the grant while this worker was acquiring its hold.
    if (this.policy && !this.policy.consume(input.tool, input.principal, policyRule)) {
      await this.releaseConsents(claim, ap2Evidence);
      await this.releaseHold(reservation?.id);
      await this.persist(operationId, 'failed', () => this.journal.fail(operationId, 'policy: the permitted use was exhausted by a concurrent call'));
      return { result: 'declined', note: 'Policy: the permitted use was exhausted by a concurrent call; nothing was dispatched' };
    }

    return this.dispatch(attempt, input, reservation);
  }

  private async dispatch(
    attempt: PaymentAttempt,
    input: PayInput,
    reservation: Reservation | undefined,
  ): Promise<PaymentOutcome> {
    const { claim, method, terms } = attempt;
    const { id: operationId } = claim;
    const { providerKey, total, merchant } = terms;
    let dispatched;
    try {
      dispatched = readDispatchResult(await method.dispatch({
        operationId,
        idempotencyKey: providerKey,
        amount: total,
        payee: merchant,
        handlerId: method.handlerId,
        description: input.description,
      }));
    } catch {
      // The provider may have committed before the connection dropped.
      // The reservation stays held and the operation stays reconcilable.
      await this.persist(operationId, 'unknown', () => this.journal.markUnknown(operationId, 'dispatch threw'));
      return { result: 'needs-reconcile', operationId, note: 'The payment result is unknown; it will be reconciled, not retried blindly' };
    }

    if (!dispatched.ok) {
      if (dispatched.definitive) {
        await this.persist(operationId, 'failed', () => this.journal.fail(operationId, dispatched.reason));
        await this.releaseConsents(claim, terms.ap2);
        await this.releaseHold(reservation?.id);
        return { result: 'failed', note: dispatched.reason, definitive: true };
      }
      await this.persist(operationId, 'unknown', () => this.journal.markUnknown(operationId, dispatched.reason));
      return { result: 'needs-reconcile', operationId, note: `Unverified result: ${dispatched.reason}` };
    }

    return this.recordPayment(attempt, dispatched, reservation);
  }

  private async recordPayment(
    attempt: PaymentAttempt,
    dispatched: ConfirmedDispatch,
    reservation: Reservation | undefined,
  ): Promise<PaymentOutcome> {
    const { claim, terms } = attempt;
    const { id: operationId, principalId } = claim;
    const { total, providerKey, method: methodName } = terms;
    const stored = { ...terms, providerReference: dispatched.providerReference };
    const receipt: PaymentReceipt = {
      operationId,
      principalId,
      status: dispatched.status,
      payee: terms.merchant,
      total,
      at: new Date(this.now()).toISOString(),
      nextAction: dispatched.status === 'captured' ? 'Nothing further is needed.' : 'The payment is authorized; capture completes it.',
      supportReference: operationId,
      providerReference: dispatched.providerReference,
    };
    // The outcome is durable before the journal says 'succeeded', so a
    // settled record always has the exact status the provider reported.
    try {
      await this.recordEvidence(() => this.store.set(this.termsKey(operationId), stored));
      await this.recordEvidence(() => this.saveOutcome(receipt, providerKey, methodName));
      if (reservation) await this.settle(claim, total);
      await this.persist(operationId, 'succeeded', () => this.journal.succeed(operationId, dispatched.providerReference));
    } catch {
      await this.journal[interruptPayment](claim, true);
      return { result: 'needs-reconcile', operationId, note: 'Payment evidence could not be saved. Check the provider before paying again.' };
    }
    await this.expireSettledTerms(operationId, stored);
    await this.host.receipts?.save(receipt);
    return { result: 'paid', receipt };
  }

  /**
   * Reconcile an unknown outcome against authoritative provider evidence.
   * Settles or releases the budget exactly once and closes the journal.
   * Never dispatches a second payment.
   *
   * On an operation that already settled it refreshes the recorded outcome
   * from the provider (an authorization since captured, a capture since
   * refunded) without touching the journal.
   */
  async reconcile(operationId: string): Promise<{ result: 'succeeded' | 'failed' | 'still-unknown'; note: string; receipt?: PaymentReceipt }> {
    let record = await this.journal.get(operationId);
    // Only inspect a stale claim, never redispatch it. CAS protects a newer
    // attempt if the journal changed while this worker was reading.
    if (record && (record.status === 'running' || (record.status === 'cancelled' && record.cancelledFrom === 'running'))
        && this.now() - Date.parse(record.updatedAt) >= 900_000) {
      await this.journal[interruptPayment](record, true);
      record = await this.journal.get(operationId);
    }
    if (!record) return { result: 'still-unknown', note: 'No operation with that id' };
    if (record.status === 'succeeded' || (record.status === 'reconciled' && record.reconciledAs === 'succeeded')) {
      return this.refreshOutcome(record);
    }
    if (record.status !== 'unknown') return { result: 'still-unknown', note: `Operation is ${record.status}, nothing to reconcile` };
    const stored = await this.terms(operationId);
    if (!stored) return { result: 'still-unknown', note: `Terms were not recorded; support must check the provider by idempotency key '${operationId}'` };
    // The exact key the provider saw: stored at dispatch, or - for a 2.0.1
    // record - the raw client key inside the legacy operation id.
    const idempotencyKey = stored.providerKey ?? operationId.replace(/^pay:/, '');
    // The original provider route, not today's default: a changed default
    // method must never make us ask the wrong provider about an old payment.
    const method = this.method(stored.method ?? undefined);
    const proof = await method.status({ idempotencyKey, providerReference: stored.providerReference });
    const state = readPaymentStatus(proof, stored.total);
    if (state.state === 'unknown') return { result: 'still-unknown', note: 'The provider does not know yet; try again later' };
    if (state.state === 'failed') {
      await this.persist(operationId, 'reconciled', () => this.journal.reconcile(operationId, { status: 'failed', note: state.detail }), 'failed');
      await this.releaseHold(`${operationId}:${record.attempt}`, 'reconcile');
      await this.releaseConsents(record, stored.ap2);
      return { result: 'failed', note: state.detail ?? 'The provider reports failure' };
    }
    const receipt: PaymentReceipt = {
      operationId,
      principalId: record.principalId,
      status: state.state,
      payee: stored.merchant,
      total: state.amount ?? stored.total,
      at: new Date(this.now()).toISOString(),
      nextAction: 'Reconciled from provider evidence.',
      supportReference: operationId,
      providerReference: stored.providerReference,
    };
    await this.saveOutcome(receipt, idempotencyKey, stored.method);
    await this.settle(record, stored.total);
    await this.persist(operationId, 'reconciled', () => this.journal.reconcile(operationId, { status: 'succeeded', resultRef: stored.providerReference }), 'succeeded');
    await this.expireSettledTerms(operationId, stored);
    await this.host.receipts?.save(receipt);
    return { result: 'succeeded', note: `Provider reports ${state.state}`, receipt };
  }

  /** Re-read the provider's state for a settled operation and record it. */
  private async refreshOutcome(record: OperationRecord): Promise<{ result: 'succeeded' | 'failed' | 'still-unknown'; note: string; receipt?: PaymentReceipt }> {
    const known = await this.receipt(record.id);
    const stored = await this.terms(record.id);
    const payee = stored?.merchant ?? known?.payee;
    const total = stored?.total ?? known?.total;
    if (payee === undefined || total === undefined) {
      return { result: 'still-unknown', note: 'Neither the terms nor a receipt are recorded for this operation; repeat the payment call with the same idempotency key and terms to recover its outcome from the provider' };
    }
    let receipt: PaymentReceipt | undefined;
    try {
      receipt = await this.recoverOutcome(record, { payee, total });
    } catch (error) {
      return { result: 'still-unknown', note: `The provider could not be asked: ${(error as Error).message}` };
    }
    if (!receipt) return { result: 'still-unknown', note: 'The provider does not know yet; try again later' };
    await this.host.receipts?.save(receipt);
    if (receipt.status === 'failed') {
      return { result: 'failed', note: 'The journal recorded success but the provider now reports failure; the recorded outcome was updated and needs review', receipt };
    }
    return { result: 'succeeded', note: `Provider reports ${receipt.status}`, receipt };
  }
}
