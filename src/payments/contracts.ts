// ── Payments: host contracts (P0) ───────────────────────────────────
//
// The gateway orchestrates; it never custodies funds or holds payment
// instruments. Everything that touches a real processor, credential
// provider or merchant system is a host-supplied adapter implementing one
// of these interfaces. Each adapter publishes what it supports so the
// gateway can refuse unsupported operations explicitly instead of
// pretending.
//
// No raw card data, private keys or client-side signing secrets ever pass
// through these contracts: hosts hand over opaque handler references and
// the gateway records only references.

import type { Money } from './money.ts';

/** What an adapter can do. Anything unlisted is refused with a clear error. */
export interface AdapterCapabilities {
  /** Stable adapter name, e.g. 'sandbox-processor'. */
  name: string;
  /** Versions this adapter implements, e.g. AP2 schema ids or ACP '2026-04-17'. */
  versions: string[];
  /** Operations it supports, named exactly as the contract methods. */
  operations: string[];
  /** True when it only simulates - receipts are never settlement. */
  simulated: boolean;
}

/** Resolves what something costs. The merchant owns prices; this reads them. */
export interface PriceResolver {
  capabilities(): AdapterCapabilities;
  /** Exact price for one item at a quantity. Must not round. */
  price(itemId: string, quantity: number): Promise<Money> | Money;
  /** Current revision of the price list - changes invalidate approvals. */
  revision(): Promise<string> | string;
}

/** Verifies AP2 (or similar) mandates. Never trusts an unverified blob. */
export interface MandateVerifier {
  capabilities(): AdapterCapabilities;
  /**
   * Verify a signed mandate document against the exact terms it claims.
   * Returns the verified claims or a rejection with a reason. Implementations
   * must use a real signature check - an always-true verifier is forbidden.
   */
  verify(input: {
    mandate: unknown;
    role: 'merchant' | 'credential-provider' | 'processor';
    expected: { merchant: string; total: Money; currency: string; expiresAt?: string; checkoutRevision?: string };
  }): Promise<{ ok: true; subject: string; issuer: string; mode: 'direct' | 'delegated'; constraints?: Record<string, unknown> } | { ok: false; reason: string }>;
}

/** A payment method or processor the host made available. */
export interface PaymentMethod {
  capabilities(): AdapterCapabilities;
  /** The handler token the provider issued for this method - never raw card data. */
  handlerId: string;
  /**
   * Dispatch a payment. MUST be idempotent under `idempotencyKey` or declare
   * `idempotent: false`, in which case the gateway reconciles before a retry.
   */
  idempotent: boolean;
  dispatch(input: {
    operationId: string;
    idempotencyKey: string;
    amount: Money;
    payee: string;
    handlerId: string;
    description?: string;
  }): Promise<{ ok: true; providerReference: string; status: 'authorized' | 'captured' } | { ok: false; definitive: boolean; reason: string }>;
  /** Look up the authoritative state of a dispatch (reconciliation). The
   *  idempotency key always works; the provider reference when one exists. */
  status(input: { idempotencyKey: string; providerReference?: string }): Promise<{ state: 'authorized' | 'captured' | 'failed' | 'refunded' | 'unknown'; amount?: Money; detail?: string }>;
  /** Capture an authorization, when the provider separates the two. */
  capture?(providerReference: string, amount?: Money): Promise<{ ok: true; receiptReference: string } | { ok: false; reason: string }>;
  /** Cancel/void an authorization. */
  cancel?(providerReference: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Refund a capture - its own separately authorized operation. */
  refund?(providerReference: string, amount?: Money): Promise<{ ok: true; refundReference: string } | { ok: false; reason: string }>;
}

/** Where receipts are looked up. Restricted to the entitled principal. */
export interface ReceiptStore {
  save(receipt: PaymentReceipt): Promise<void>;
  get(operationId: string): Promise<PaymentReceipt | undefined>;
}

/** The safe receipt a user sees. No mandate, no credentials, no raw provider body. */
export interface PaymentReceipt {
  operationId: string;
  /**
   * Owner of the receipt. Stored with it so entitlement can be proven even
   * when the operation journal is unavailable or has expired. Never sent to
   * the caller.
   */
  principalId?: string;
  status: 'authorized' | 'captured' | 'failed' | 'refunded' | 'unknown';
  payee: string;
  total: Money;
  at: string;
  /** What happened next, in plain words. */
  nextAction: string;
  /** A reference support can use without exposing anything secret. */
  supportReference: string;
  /** The protocol-side reference (ACP session id, MPP challenge id...). */
  protocolReference?: string;
  /** The host processor's reference. */
  providerReference?: string;
}

/** Every adapter set the payments feature needs, all optional per profile. */
export interface PaymentHost {
  price?: PriceResolver;
  mandateVerifier?: MandateVerifier;
  methods?: PaymentMethod[];
  receipts?: ReceiptStore;
}

/**
 * One canonical fingerprint of the immutable terms a payment decision is
 * bound to. Any change to price, payee or quantity changes the hash, so an
 * earlier approval no longer applies.
 */
export interface TermsFingerprintInput {
  merchant: string;
  action: string;
  items: { id: string; quantity: number; unit: Money }[];
  total: Money;
  currency: string;
  expiresAt?: string;
  method?: string;
  metadata?: Record<string, string>;
}
