// ── AP2 v0.2: mandate verification (the merchant role) ──────────────
//
// AgentGate verifies the Checkout Mandate in the *Merchant* role and
// verifies the linked Payment Mandate through the credential provider /
// processor boundary. It never custodies funds and never invents a
// signature format: mandates are SD-JWTs verified with node:crypto
// (see jose.ts), and the accepted schema identifiers are the exact vct
// strings from AP2 v0.2.
//
// Pinned profile:
//   vct  mandate.checkout.1 / mandate.checkout.open.1
//   vct  mandate.payment.1  / mandate.payment.open.1
//   JWS  ES256 (P-256), EdDSA (Ed25519), RS256 (RSA)
//   hash sha-256 (the only _sd_alg this implementation accepts)

import { fromBase64url, parseJws, parseSdJwt, expandSdJwt, sdHash, sha256b64, signJws, verifyJws, checkTimeClaims, publicKey, privateKey, thumbprint, jcs, type Jwk, type SdJwt } from './jose.ts';
import type { Money } from './money.ts';
import { addMoney, assertMoney, parseMoney, money } from './money.ts';

export const AP2_VERSIONS = {
  checkoutClosed: 'mandate.checkout.1',
  checkoutOpen: 'mandate.checkout.open.1',
  paymentClosed: 'mandate.payment.1',
  paymentOpen: 'mandate.payment.open.1',
} as const;

export const AP2_HASH_ALG = 'sha-256';

export class Ap2Error extends Error {
  /** One of the AP2 error codes (or a precise local extension). */
  readonly code: 'invalid_credential' | 'unresolved_constraint' | 'invalid_mandate' | 'mandates_not_supported' | 'mismatched_terms' | 'expired' | 'unsupported_mode' | 'invalid_receipt';
  constructor(code: Ap2Error['code'], message: string) {
    super(message);
    this.name = 'Ap2Error';
    this.code = code;
  }
}

export interface Ap2Merchant {
  id: string;
  name: string;
  website?: string;
}

/** The merchant role's view of one checkout, independent of wire format. */
export interface Ap2CheckoutView {
  merchantId: string;
  total: Money;
  /** Stable identifier for this checkout revision (merchant-defined). */
  revision?: string;
  lineItems?: { id: string; quantity: number }[];
}

export interface Ap2VerifierOptions {
  merchant: Ap2Merchant;
  /** Public keys trusted to have signed Checkout Mandates for this merchant. */
  trustedCheckoutKeys: Jwk[];
  /** Public keys trusted to have signed Payment Mandates (credential provider side). */
  trustedPaymentKeys?: Jwk[];
  /** The key this verifier signs receipts with (the merchant's receipt key). */
  receiptKey?: Jwk;
  receiptIssuer?: string;
  /**
   * The credential provider / processor boundary. When absent the gateway
   * performs the local cryptographic verification and says so in the result.
   */
  credentialProvider?: MandateVerifier;
  now?: () => number;
  clockSkewSeconds?: number;
}

/** A replaceable host contract for the credential-provider boundary. */
export interface MandateVerifier {
  readonly name: string;
  readonly supports: { modes: ('direct' | 'delegated')[]; algorithms: string[] };
  verifyPaymentMandate(input: {
    mandate: Record<string, unknown>;
    checkoutHash: string;
    payee: Ap2Merchant;
    amount: Money;
  }): Promise<{ ok: true; reference: string } | { ok: false; error: string }>;
}

export interface CheckoutVerification {
  checkoutJwt: string;
  checkoutHash: string;
  checkout: Record<string, unknown>;
  mode: 'direct' | 'delegated';
  receipt: string;
}

export interface PaymentVerification {
  checkoutHash: string;
  payee: Ap2Merchant;
  amount: Money;
  mode: 'direct' | 'delegated';
  /** Who checked the payment mandate: 'local-crypto' or the adapter's name. */
  verifiedBy: string;
  reference: string;
  receipt: string;
}

const decodeJwtPayload = (jwt: string): Record<string, unknown> => {
  const jws = parseJws(jwt);
  return jws.payload;
};

const sameMerchant = (a: { id?: string; name?: string }, b: Ap2Merchant): boolean =>
  a.id !== undefined ? a.id === b.id : a.name === b.name;

function keyAlgorithm(key: Jwk, role: 'sign' | 'verify'): string | undefined {
  const alg = key.kty === 'EC' && key.crv === 'P-256' ? 'ES256'
    : key.kty === 'OKP' && key.crv === 'Ed25519' ? 'EdDSA'
    : key.kty === 'RSA' ? 'RS256' : undefined;
  const ops = (key as Jwk & { key_ops?: string[] }).key_ops;
  if ((key.alg !== undefined && key.alg !== alg) || (key.use !== undefined && key.use !== 'sig') ||
      (ops !== undefined && (!Array.isArray(ops) || !ops.includes(role)))) return undefined;
  return alg;
}

function verifyIssuer(jws: ReturnType<typeof parseJws>, keys: Jwk[]): void {
  for (const jwk of keys) {
    if (jws.header.kid && jwk.kid && jws.header.kid !== jwk.kid) continue;
    const alg = keyAlgorithm(jwk, 'verify');
    if (!alg || alg !== jws.header.alg) continue;
    try {
      verifyJws(jws, publicKey(jwk), { algorithms: [alg] });
      return;
    } catch { /* A trust set may hold both sides of a rotation. */ }
  }
  throw new Ap2Error('invalid_credential', 'No trusted key verifies this JWS');
}

function verifyKeyBinding(sd: SdJwt, holderKey: Jwk, options: { audience: string; nonce?: string; now: number; clockSkewSeconds?: number }): void {
  const binding = sd.keyBinding;
  if (!binding || binding.header.typ !== 'kb+jwt') throw new Ap2Error('invalid_credential', 'The mandate needs a key-binding JWT');
  verifyIssuer(binding, [holderKey]);
  if (binding.payload.sd_hash !== sdHash(sd)) throw new Ap2Error('invalid_credential', 'Key-binding sd_hash mismatch');
  if (binding.payload.aud !== options.audience) throw new Ap2Error('invalid_credential', 'Key-binding audience mismatch');
  if (typeof binding.payload.iat !== 'number' || typeof binding.payload.nonce !== 'string' || !binding.payload.nonce ||
      (options.nonce !== undefined && binding.payload.nonce !== options.nonce)) {
    throw new Ap2Error('invalid_credential', 'Invalid or missing key-binding timestamp or nonce');
  }
  checkTimeClaims(binding.payload, { now: options.now, clockSkewSeconds: options.clockSkewSeconds, requireExp: true });
}

function dateValue(date: unknown): number {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date.slice(0, 10)).toISOString().slice(0, 10) !== date.slice(0, 10)) {
    throw new Ap2Error('unresolved_constraint', 'Invalid date constraint');
  }
  return Date.parse(date);
}

function delegation(sd: SdJwt, vct: string) {
  const { claims, undisclosed } = expandSdJwt(sd);
  if (claims.vct !== vct) throw new Ap2Error('invalid_mandate', 'Open mandate has the wrong vct');
  if (undisclosed.length || (claims.constraints !== undefined && !Array.isArray(claims.constraints))) {
    throw new Ap2Error('unresolved_constraint', 'Open mandate constraints must be disclosed');
  }
  const holder = (claims.cnf as { jwk?: Jwk })?.jwk;
  if (!holder || !keyAlgorithm(holder, 'verify')) throw new Ap2Error('invalid_credential', 'Missing holder key');
  return { holder, constraints: (claims.constraints ?? []) as unknown[] };
}

function verifyView(expected: Ap2CheckoutView, checkout: Record<string, unknown>) {
  const total = readCheckoutTotal(checkout);
  assertMoney(expected.total);
  if (expected.total.minor !== total.minor || expected.total.format.code !== total.format.code ||
      expected.total.format.decimals !== total.format.decimals || expected.total.format.network !== undefined) {
    throw new Ap2Error('mismatched_terms', 'The signed checkout total is not the expected total');
  }
  if (expected.revision !== undefined && (checkout.revision == null || String(checkout.revision) !== expected.revision)) {
    throw new Ap2Error('mismatched_terms', 'The signed checkout revision changed');
  }
  if (expected.lineItems !== undefined) {
    const items = (raw: unknown) => {
      if (!Array.isArray(raw) || !raw.length) throw new Ap2Error('mismatched_terms', 'Missing line items');
      return raw.map((v) => {
        if (typeof v?.id !== 'string' || !v.id || !Number.isSafeInteger(v.quantity) || v.quantity <= 0)
          throw new Ap2Error('mismatched_terms', 'Invalid line items');
        return JSON.stringify([v.id, v.quantity]);
      }).sort();
    };
    if (jcs(items(checkout.line_items)) !== jcs(items(expected.lineItems))) throw new Ap2Error('mismatched_terms', 'Checkout line items differ');
  }
}

function evaluateConstraints(kind: 'checkout' | 'payment', constraints: unknown[], closed: Record<string, unknown>, checkoutHash: string, now: number): void {
  if (!Array.isArray(constraints)) throw new Ap2Error('unresolved_constraint', 'constraints must be an array');
  for (const constraint of constraints) {
    const entry = constraint as Record<string, unknown>;
    const type = entry?.type;
    if (type === 'payment.amount_range') {
      // In the merchant role the relevant amount is the checkout total; in the
      // credential-provider role it is the payment mandate's amount.
      if ((entry.min === undefined && entry.max === undefined) ||
          [entry.min, entry.max].some((v) => v !== undefined && (!Number.isSafeInteger(v) || (v as number) < 0))) {
        throw new Ap2Error('unresolved_constraint', 'Invalid amount constraint');
      }
      let amountMinor: number | undefined;
      let currency: string | undefined;
      if (kind === 'checkout') {
        const total = readCheckoutTotal(closed);
        amountMinor = total.minor;
        currency = total.format.code;
      } else {
        const amount = closed.payment_amount as { amount?: number; currency?: string } | undefined;
        amountMinor = amount?.amount;
        currency = amount?.currency;
      }
      if (typeof amountMinor !== 'number') throw new Ap2Error('unresolved_constraint', 'The closed mandate states no amount');
      if (entry.currency !== currency) throw new Ap2Error('unresolved_constraint', 'amount_range currency mismatch');
      if (typeof entry.max === 'number' && amountMinor > entry.max) throw new Ap2Error('unresolved_constraint', 'amount exceeds max');
      if (typeof entry.min === 'number' && amountMinor < entry.min) throw new Ap2Error('unresolved_constraint', 'amount below min');
    } else if (type === 'payment.allowed_payees') {
      const payee = closed.payee as { id?: string; name?: string } | undefined;
      const allowed = Array.isArray(entry.allowed) ? entry.allowed as { id?: string; name?: string }[] : [];
      if (!payee || !allowed.some((candidate) => sameMerchant(candidate, { id: payee.id ?? '', name: payee.name ?? '' }))) {
        throw new Ap2Error('unresolved_constraint', 'payee is not allowed');
      }
    } else if (type === 'payment.reference') {
      if (entry.conditional_transaction_id !== checkoutHash) throw new Ap2Error('unresolved_constraint', 'payment.reference does not match this checkout');
    } else if (type === 'payment.execution_date') {
      const date = closed.execution_date === undefined ? now : dateValue(closed.execution_date);
      if (entry.not_before === undefined && entry.not_after === undefined) throw new Ap2Error('unresolved_constraint', 'Empty date constraint');
      if (entry.not_before !== undefined && date < dateValue(entry.not_before)) throw new Ap2Error('unresolved_constraint', 'execution date before not_before');
      if (entry.not_after !== undefined && date > dateValue(entry.not_after)) throw new Ap2Error('unresolved_constraint', 'execution date after not_after');
    } else if (type === 'checkout.allowed_merchants') {
      const merchant = closed.merchant as { id?: string; name?: string } | undefined;
      const allowed = Array.isArray(entry.allowed) ? entry.allowed as { id?: string; name?: string }[] : [];
      if (!merchant || !allowed.some((candidate) => sameMerchant(candidate, { id: merchant.id ?? '', name: merchant.name ?? '' }))) {
        throw new Ap2Error('unresolved_constraint', 'merchant is not allowed');
      }
    } else if (type === 'checkout.line_items') {
      // Supported profile: every requirement must be satisfiable by the
      // checkout's line items (greedy match; documented in docs/payments.md).
      const items = Array.isArray(closed.line_items) ? closed.line_items as { id?: string; quantity?: number }[] : [];
      const requirements = Array.isArray(entry.items) ? entry.items as { acceptable_items?: { id?: string }[]; quantity?: number }[] : [];
      const pool = new Map<string, number>();
      if (!requirements.length) throw new Ap2Error('unresolved_constraint', 'Empty item constraint');
      for (const item of items) {
        const n = item?.quantity === undefined ? 1 : item.quantity;
        if (!item?.id || typeof item.id !== 'string' || !Number.isSafeInteger(n) || n <= 0) throw new Ap2Error('unresolved_constraint', 'Invalid item constraint');
        pool.set(item.id, (pool.get(item.id) ?? 0) + n);
      }
      for (const requirement of requirements) {
        let need = requirement?.quantity === undefined ? 1 : requirement.quantity;
        if (!Number.isSafeInteger(need) || need <= 0 || !Array.isArray(requirement?.acceptable_items)) {
          throw new Ap2Error('unresolved_constraint', 'Invalid quantity constraint');
        }
        for (const candidate of requirement.acceptable_items) {
          if (typeof candidate?.id !== 'string' || !candidate.id) throw new Ap2Error('unresolved_constraint', 'Invalid candidate constraint');
          const available = pool.get(candidate.id) ?? 0;
          const take = Math.min(need, available);
          pool.set(candidate.id, available - take);
          need -= take;
          if (need === 0) break;
        }
        if (need > 0) throw new Ap2Error('unresolved_constraint', 'checkout.line_items cannot be satisfied');
      }
    } else {
      // Per AP2: any unknown constraint MUST be treated as failing evaluation.
      throw new Ap2Error('unresolved_constraint', `Unsupported constraint type '${String(type)}'`);
    }
  }
  void kind;
}

export class Ap2Verifier {
  readonly options: Ap2VerifierOptions;

  constructor(options: Ap2VerifierOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Time-claim checks are part of mandate verification; map failures to AP2
   * codes. Every credential in the chain must expire: a mandate with no exp
   * would otherwise be valid forever, so the claim is required here.
   */
  private verifyTimes(claims: Record<string, unknown>): void {
    try {
      checkTimeClaims(claims, { now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds, requireExp: true });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'expired') throw new Ap2Error('expired', 'The mandate has expired');
      throw new Ap2Error('invalid_credential', (error as Error).message);
    }
  }

  /**
   * Merchant-role verification of a closed Checkout Mandate.
   * The merchant must recognize the checkout JWT (it signed it) and the
   * mandate must bind to exactly that JWT.
   */
  async verifyCheckoutMandate(presentation: string, options: {
    checkoutJwt: string;
    expected: Ap2CheckoutView;
    openMandates?: string[];
    nonce?: string;
  }): Promise<CheckoutVerification> {
    const sd = parseSdJwt(presentation);

    // Delegated chain first: the holder key it endorses is what may have
    // signed the closed mandate. No silent downgrade to direct approval.
    const chainKeys: Jwk[] = [];
    const chainConstraints: unknown[] = [];
    let mode: 'direct' | 'delegated' = 'direct';
    if (options.openMandates?.length) {
      mode = 'delegated';
      for (const open of options.openMandates) {
        const openSd = parseSdJwt(open);
        verifyIssuer(openSd.issuer, this.options.trustedCheckoutKeys);
        this.verifyTimes(openSd.issuer.payload);
        const openEvidence = delegation(openSd, AP2_VERSIONS.checkoutOpen);
        chainKeys.push(openEvidence.holder);
        chainConstraints.push(...openEvidence.constraints);
      }
    }

    verifyIssuer(sd.issuer, [...this.options.trustedCheckoutKeys, ...chainKeys]);
    this.verifyTimes(sd.issuer.payload);
    const expanded = expandSdJwt(sd);
    const claims = expanded.claims;
    if (claims.vct !== AP2_VERSIONS.checkoutClosed) {
      throw new Ap2Error('invalid_mandate', `Not a closed checkout mandate (vct '${String(claims.vct)}')`);
    }
    const checkoutJwt = claims.checkout_jwt;
    if (typeof checkoutJwt !== 'string') throw new Ap2Error('invalid_mandate', 'The mandate discloses no checkout_jwt');
    if (checkoutJwt !== options.checkoutJwt) throw new Ap2Error('mismatched_terms', 'The mandate is bound to a different checkout JWT');
    const expectedHash = sha256b64(options.checkoutJwt);
    if (claims.checkout_hash !== expectedHash) throw new Ap2Error('mismatched_terms', 'checkout_hash does not match the signed checkout JWT');
    // A closed mandate from an agent key without its open chain is not
    // autonomous authority - refuse rather than downgrade, before anything
    // else is trusted.
    if (!options.openMandates?.length && !sd.keyBinding && sd.issuer.payload.aud !== undefined) {
      throw new Ap2Error('unsupported_mode', 'This mandate needs its open-mandate chain; delegated verification is not optional');
    }
    // The merchant must have signed this checkout itself.
    verifyIssuer(parseJws(options.checkoutJwt), this.options.trustedCheckoutKeys);
    const checkout = decodeJwtPayload(options.checkoutJwt);
    this.verifyTimes(checkout);

    // The merchant compares the signed checkout to its own authoritative view.
    const merchant = checkout.merchant as { id?: string; name?: string } | undefined;
    if (!merchant || !sameMerchant(merchant, this.options.merchant)) {
      throw new Ap2Error('mismatched_terms', 'The signed checkout names a different merchant');
    }
    if (options.expected.merchantId !== this.options.merchant.id) {
      throw new Ap2Error('mismatched_terms', 'The expected view names a different merchant');
    }
    verifyView(options.expected, checkout);

    const cnfKey = (claims.cnf as { jwk?: Jwk } | undefined)?.jwk;
    if (!sd.keyBinding && (options.nonce !== undefined || claims.cnf !== undefined)) {
      throw new Ap2Error('invalid_credential', 'A holder key or expected nonce requires key binding');
    }
    const holderKey = mode === 'delegated' ? chainKeys[chainKeys.length - 1] : cnfKey;
    if (mode === 'delegated') {
      if (!sd.keyBinding) throw new Ap2Error('invalid_credential', 'A delegated mandate needs its key-binding JWT');
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate chain has no cnf key to bind');
      verifyKeyBinding(sd, holderKey, { audience: this.options.merchant.id, nonce: options.nonce, now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
      evaluateConstraints('checkout', chainConstraints, checkout, expectedHash, this.now());
    } else if (sd.keyBinding) {
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate has a key-binding JWT but no cnf key to bind it');
      verifyKeyBinding(sd, holderKey, { audience: this.options.merchant.id, nonce: options.nonce, now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
    }

    const receipt = this.issueReceipt('checkout', {
      status: 'Success',
      reference: sdHash(sd),
      order_id: typeof checkout.order_id === 'string' ? checkout.order_id : undefined,
    });
    return { checkoutJwt: options.checkoutJwt, checkoutHash: expectedHash, checkout, mode, receipt };
  }

  /**
   * Credential-provider-side verification of the linked Payment Mandate:
   * bound to the same checkout, same payee, exact same amount.
   */
  async verifyPaymentMandate(presentation: string, options: {
    checkoutHash: string;
    payee: Ap2Merchant;
    amount: Money;
    openMandates?: string[];
    nonce?: string;
  }): Promise<PaymentVerification> {
    assertMoney(options.amount);
    if (!sameMerchant(options.payee, this.options.merchant) || options.amount.format.network !== undefined ||
        options.amount.format.decimals !== decimalsFor(options.amount.format.code)) {
      throw new Ap2Error('mismatched_terms', 'The configured payee or currency precision differs');
    }
    const sd = parseSdJwt(presentation);
    const keys = this.options.trustedPaymentKeys ?? this.options.trustedCheckoutKeys;

    const chainKeys: Jwk[] = [];
    const chainConstraints: unknown[] = [];
    let mode: 'direct' | 'delegated' = 'direct';
    if (options.openMandates?.length) {
      mode = 'delegated';
      for (const open of options.openMandates) {
        const openSd = parseSdJwt(open);
        verifyIssuer(openSd.issuer, keys);
        this.verifyTimes(openSd.issuer.payload);
        const openEvidence = delegation(openSd, AP2_VERSIONS.paymentOpen);
        chainKeys.push(openEvidence.holder);
        chainConstraints.push(...openEvidence.constraints);
      }
    }

    verifyIssuer(sd.issuer, [...keys, ...chainKeys]);
    this.verifyTimes(sd.issuer.payload);
    const expanded = expandSdJwt(sd);
    const claims = expanded.claims;
    if (claims.vct !== AP2_VERSIONS.paymentClosed) {
      throw new Ap2Error('invalid_mandate', `Not a closed payment mandate (vct '${String(claims.vct)}')`);
    }
    if (mode === 'direct' && !sd.keyBinding && claims.aud !== undefined) {
      throw new Ap2Error('unsupported_mode', 'This mandate needs its open-mandate chain');
    }
    if (claims.transaction_id !== options.checkoutHash) {
      throw new Ap2Error('mismatched_terms', 'The payment mandate is bound to a different checkout');
    }
    const payee = claims.payee as { id?: string; name?: string } | undefined;
    if (!payee || !sameMerchant(payee, options.payee)) throw new Ap2Error('mismatched_terms', 'The payment mandate names a different payee');
    const amount = claims.payment_amount as { amount?: number; currency?: string } | undefined;
    if (!amount || amount.amount !== options.amount.minor || amount.currency !== options.amount.format.code) {
      throw new Ap2Error('mismatched_terms', `The payment mandate amount ${amount?.amount} ${amount?.currency} is not ${options.amount.minor} ${options.amount.format.code}`);
    }

    const cnfKey = (claims.cnf as { jwk?: Jwk } | undefined)?.jwk;
    if (!sd.keyBinding && (options.nonce !== undefined || claims.cnf !== undefined)) {
      throw new Ap2Error('invalid_credential', 'A holder key or expected nonce requires key binding');
    }
    const holderKey = mode === 'delegated' ? chainKeys[chainKeys.length - 1] : cnfKey;
    if (mode === 'delegated') {
      if (!sd.keyBinding) throw new Ap2Error('invalid_credential', 'A delegated mandate needs its key-binding JWT');
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate chain has no cnf key to bind');
      verifyKeyBinding(sd, holderKey, { audience: 'credential-provider', nonce: options.nonce, now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
      evaluateConstraints('payment', chainConstraints, claims, options.checkoutHash, this.now());
    } else if (sd.keyBinding) {
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate has a key-binding JWT but no cnf key to bind it');
      verifyKeyBinding(sd, holderKey, { audience: 'credential-provider', nonce: options.nonce, now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
    }

    // The credential provider / processor boundary, when configured, must
    // produce its own evidence. Its refusal is final.
    let verifiedBy = 'local-crypto';
    let reference = sdHash(sd);
    if (this.options.credentialProvider) {
      const adapter = this.options.credentialProvider;
      if (!adapter.supports.modes.includes(mode)) throw new Ap2Error('unsupported_mode', `The configured verifier does not support ${mode} mandates`);
      const verdict = await adapter.verifyPaymentMandate({
        mandate: claims,
        checkoutHash: options.checkoutHash,
        payee: options.payee,
        amount: options.amount,
      });
      if (!verdict.ok) throw new Ap2Error('invalid_mandate', `${adapter.name} rejected the payment mandate: ${verdict.error}`);
      verifiedBy = adapter.name;
      reference = verdict.reference;
    }

    const receipt = this.issueReceipt('payment', {
      status: 'Success',
      reference: sdHash(sd),
      payment_id: reference,
    });
    return { checkoutHash: options.checkoutHash, payee: options.payee, amount: options.amount, mode, verifiedBy, reference, receipt };
  }

  /** Sign a Checkout or Payment Receipt (see AP2 receipt schemas). */
  issueReceipt(kind: 'checkout' | 'payment', claims: {
    status: 'Success' | 'Error';
    reference: string;
    error?: string;
    error_description?: string;
    order_id?: string;
    payment_id?: string;
    psp_confirmation_id?: string;
  }): string {
    const jwk = this.options.receiptKey;
    if (!jwk) throw new Ap2Error('invalid_receipt', 'No receipt signing key is configured');
    const now = Math.floor(this.now() / 1000);
    const payload: Record<string, unknown> = {
      iss: this.options.receiptIssuer ?? this.options.merchant.id,
      iat: now,
      status: claims.status,
      reference: claims.reference,
    };
    if ((kind !== 'checkout' && kind !== 'payment') || (claims.status !== 'Success' && claims.status !== 'Error') ||
        typeof claims.reference !== 'string' || !claims.reference || (kind === 'checkout' && claims.payment_id !== undefined)) {
      throw new Ap2Error('invalid_receipt', 'Invalid receipt fields');
    }
    if (kind === 'payment' && (typeof claims.payment_id !== 'string' || !claims.payment_id)) {
      throw new Ap2Error('invalid_receipt', 'A payment receipt needs a payment_id');
    }
    for (const field of ['error', 'error_description', 'order_id', 'payment_id', 'psp_confirmation_id'] as const) {
      if (claims[field] !== undefined) payload[field] = claims[field];
    }
    const alg = keyAlgorithm(jwk, 'sign');
    if (!alg) throw new Ap2Error('invalid_receipt', 'Receipt key is not authorized for signing');
    return signJws(payload, privateKey(jwk), { alg, typ: 'JWT', kid: jwk.kid });
  }

  /** Verify a receipt this or another role issued. */
  verifyReceipt(receipt: string, options: { keys: Jwk[]; kind: 'checkout' | 'payment'; mandateHash?: string }): Record<string, unknown> {
    const jws = parseJws(receipt);
    verifyIssuer(jws, options.keys);
    checkTimeClaims(jws.payload, { now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
    if (jws.payload.iss !== (this.options.receiptIssuer ?? this.options.merchant.id)) throw new Ap2Error('invalid_receipt', 'The receipt issuer differs');
    if (options.kind === 'checkout' && jws.payload.payment_id !== undefined) throw new Ap2Error('invalid_receipt', 'A payment receipt cannot stand in for a checkout receipt');
    if (typeof jws.payload.iat !== 'number' || typeof jws.payload.reference !== 'string' || !jws.payload.reference) throw new Ap2Error('invalid_receipt', 'Invalid receipt metadata');
    if (jws.payload.status !== 'Success' && jws.payload.status !== 'Error') throw new Ap2Error('invalid_receipt', 'A receipt has status Success or Error');
    if (options.mandateHash && jws.payload.reference !== options.mandateHash) throw new Ap2Error('invalid_receipt', 'The receipt references a different mandate');
    if (options.kind !== 'payment' && options.kind !== 'checkout') throw new Ap2Error('invalid_receipt', 'Invalid receipt kind');
    if (options.kind === 'payment' && (typeof jws.payload.payment_id !== 'string' || !jws.payload.payment_id)) throw new Ap2Error('invalid_receipt', 'A payment receipt needs payment_id');
    return jws.payload;
  }
}

/** Read the total from a merchant checkout payload - minor units, explicit currency. */
export function readCheckoutTotal(checkout: Record<string, unknown>): Money {
  const totals = checkout.totals as { total?: number; currency?: string } | undefined;
  if (totals && typeof totals.total === 'number' && typeof totals.currency === 'string') {
    if (checkout.currency !== undefined && checkout.currency !== totals.currency) throw new Ap2Error('mismatched_terms', 'Conflicting checkout currencies');
    return assertMoney(money(totals.total, { code: totals.currency.toUpperCase(), decimals: decimalsFor(totals.currency) }));
  }
  const currency = checkout.currency;
  const major = checkout.total_price;
  if (typeof major === 'number' && typeof currency === 'string') {
    const decimals = decimalsFor(currency);
    try { return assertMoney(parseMoney(String(major), { code: currency.toUpperCase(), decimals })); }
    catch { throw new Ap2Error('mismatched_terms', 'total_price has invalid precision or amount for the currency'); }
  }
  throw new Ap2Error('mismatched_terms', 'The checkout has no readable total');
}

function decimalsFor(code: string): number {
  const upper = code.toUpperCase();
  if (['JPY', 'KRW', 'VND', 'CLP', 'ISK'].includes(upper)) return 0;
  if (['BHD', 'KWD', 'JOD', 'OMR', 'TND'].includes(upper)) return 3;
  return 2;
}

/** Build an unsigned checkout payload for fixtures/demos (merchant-side). */
export function checkoutPayload(input: { merchant: Ap2Merchant; orderId?: string; items: { id: string; title?: string; quantity: number; unit: Money }[]; currency?: string }): Record<string, unknown> {
  const currency = input.currency ?? input.items[0]?.unit.format.code ?? 'USD';
  let total: Money | undefined;
  for (const item of input.items) {
    const unit = assertMoney(item.unit, { allowZero: true });
    if (!item.id || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || unit.format.code !== currency ||
        unit.format.network !== undefined || unit.format.decimals !== decimalsFor(currency)) {
      throw new Ap2Error('mismatched_terms', 'The checkout requires valid items in one currency');
    }
    const line = money(unit.minor * item.quantity, unit.format);
    total = total ? addMoney(total, line) : line;
  }
  if (!total) throw new Ap2Error('mismatched_terms', 'A checkout needs at least one item');
  assertMoney(total);
  return {
    order_id: input.orderId,
    merchant: input.merchant,
    line_items: input.items.map((item) => ({ id: item.id, product: { id: item.id, title: item.title ?? item.id }, quantity: item.quantity })),
    totals: { total: total.minor, currency },
    currency,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600,
  };
}

export { jcs, thumbprint, fromBase64url };
export type { Jwk, SdJwt };
