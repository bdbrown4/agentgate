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
import { addMoney, assertMoney } from './money.ts';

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

function trustKey(jws: ReturnType<typeof parseJws>, keys: Jwk[]): void {
  const errors: string[] = [];
  for (const jwk of keys) {
    if (jws.header.kid && jwk.kid && jws.header.kid !== jwk.kid) continue;
    try {
      verifyJws(jws, publicKey(jwk));
      return;
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  throw new Ap2Error('invalid_credential', `No trusted key verifies this JWS (${errors.join('; ') || 'no candidate keys'})`);
}

function allowedAlgorithms(keys: Jwk[]): string[] {
  const algs = new Set<string>();
  for (const key of keys) {
    if (key.kty === 'EC' && key.crv === 'P-256') algs.add('ES256');
    else if (key.kty === 'OKP' && key.crv === 'Ed25519') algs.add('EdDSA');
    else if (key.kty === 'RSA') algs.add('RS256');
  }
  return [...algs];
}

function verifyIssuer(jws: ReturnType<typeof parseJws>, keys: Jwk[]): void {
  const allowed = allowedAlgorithms(keys);
  const errors: string[] = [];
  for (const jwk of keys) {
    if (jws.header.kid && jwk.kid && jws.header.kid !== jwk.kid) continue;
    try {
      verifyJws(jws, publicKey(jwk), { algorithms: allowed });
      return;
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  throw new Ap2Error('invalid_credential', `No trusted key verifies this JWS (${errors.join('; ') || 'no candidate keys'})`);
}

/** Verify a key-binding JWT against the holder key the chain endorses. */
function verifyKeyBinding(sd: SdJwt, holderKey: Jwk, options: { audience: string; nonce?: string }): void {
  const binding = sd.keyBinding;
  if (!binding) throw new Ap2Error('invalid_credential', 'The mandate presentation has no key-binding JWT');
  verifyJws(binding, publicKey(holderKey), { algorithms: allowedAlgorithms([holderKey]) });
  const expected = sdHash(sd);
  if (binding.payload.sd_hash !== expected) throw new Ap2Error('invalid_credential', 'The key-binding sd_hash does not match this presentation');
  if (binding.payload.aud !== options.audience) throw new Ap2Error('invalid_credential', `The key-binding audience is not '${options.audience}'`);
  if (options.nonce !== undefined && binding.payload.nonce !== options.nonce) throw new Ap2Error('invalid_credential', 'The key-binding nonce does not match');
  checkTimeClaims(binding.payload, { clockSkewSeconds: 60, requireExp: true });
}

/** Evaluate the open-mandate constraints this implementation knows, against the closed mandate. */
function evaluateConstraints(kind: 'checkout' | 'payment', constraints: unknown[], closed: Record<string, unknown>, checkoutHash: string): void {
  if (!Array.isArray(constraints)) throw new Ap2Error('unresolved_constraint', 'constraints must be an array');
  for (const constraint of constraints) {
    const entry = constraint as Record<string, unknown>;
    const type = entry?.type;
    if (type === 'payment.amount_range') {
      // In the merchant role the relevant amount is the checkout total; in the
      // credential-provider role it is the payment mandate's amount.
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
      const date = closed.execution_date ? Date.parse(String(closed.execution_date)) : Date.now();
      if (typeof entry.not_before === 'string' && date < Date.parse(entry.not_before)) throw new Ap2Error('unresolved_constraint', 'execution date before not_before');
      if (typeof entry.not_after === 'string' && date > Date.parse(entry.not_after)) throw new Ap2Error('unresolved_constraint', 'execution date after not_after');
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
      const pool = items.map((item) => ({ id: item.id, quantity: item.quantity ?? 1 }));
      for (const requirement of requirements) {
        let need = requirement.quantity ?? 1;
        for (const candidate of requirement.acceptable_items ?? []) {
          const slot = pool.find((item) => item.id === candidate.id && item.quantity > 0);
          if (!slot) continue;
          const take = Math.min(need, slot.quantity);
          slot.quantity -= take;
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
        const openClaims = expandSdJwt(openSd).claims;
        if (openClaims.vct !== AP2_VERSIONS.checkoutOpen) throw new Ap2Error('invalid_mandate', 'An open mandate has the wrong vct');
        const cnf = openClaims.cnf as { jwk?: Jwk } | undefined;
        if (!cnf?.jwk) throw new Ap2Error('invalid_credential', 'The open mandate endorses no holder key');
        chainKeys.push(cnf.jwk);
        chainConstraints.push(...((openClaims.constraints as unknown[]) ?? []));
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
    trustKey(parseJws(options.checkoutJwt), this.options.trustedCheckoutKeys);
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
    const checkoutTotal = readCheckoutTotal(checkout);
    if (checkoutTotal.minor !== options.expected.total.minor || checkoutTotal.format.code !== options.expected.total.format.code) {
      throw new Ap2Error('mismatched_terms', `The signed checkout total ${checkoutTotal.minor} ${checkoutTotal.format.code} is not the expected ${options.expected.total.minor} ${options.expected.total.format.code}`);
    }

    const cnfKey = (claims.cnf as { jwk?: Jwk } | undefined)?.jwk;
    const holderKey = mode === 'delegated' ? chainKeys[chainKeys.length - 1] : cnfKey;
    if (mode === 'delegated') {
      if (!sd.keyBinding) throw new Ap2Error('invalid_credential', 'A delegated mandate needs its key-binding JWT');
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate chain has no cnf key to bind');
      verifyKeyBinding(sd, holderKey, { audience: this.options.merchant.id, nonce: options.nonce });
      evaluateConstraints('checkout', chainConstraints, checkout, expectedHash);
    } else if (sd.keyBinding) {
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate has a key-binding JWT but no cnf key to bind it');
      verifyKeyBinding(sd, holderKey, { audience: this.options.merchant.id, nonce: options.nonce });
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
        const openClaims = expandSdJwt(openSd).claims;
        if (openClaims.vct !== AP2_VERSIONS.paymentOpen) throw new Ap2Error('invalid_mandate', 'An open payment mandate has the wrong vct');
        const cnf = openClaims.cnf as { jwk?: Jwk } | undefined;
        if (!cnf?.jwk) throw new Ap2Error('invalid_credential', 'The open mandate endorses no holder key');
        chainKeys.push(cnf.jwk);
        chainConstraints.push(...((openClaims.constraints as unknown[]) ?? []));
      }
    }

    verifyIssuer(sd.issuer, [...keys, ...chainKeys]);
    this.verifyTimes(sd.issuer.payload);
    const expanded = expandSdJwt(sd);
    const claims = expanded.claims;
    if (claims.vct !== AP2_VERSIONS.paymentClosed) {
      throw new Ap2Error('invalid_mandate', `Not a closed payment mandate (vct '${String(claims.vct)}')`);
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
    const holderKey = mode === 'delegated' ? chainKeys[chainKeys.length - 1] : cnfKey;
    if (mode === 'delegated') {
      if (!sd.keyBinding) throw new Ap2Error('invalid_credential', 'A delegated mandate needs its key-binding JWT');
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate chain has no cnf key to bind');
      verifyKeyBinding(sd, holderKey, { audience: 'credential-provider', nonce: options.nonce });
      evaluateConstraints('payment', chainConstraints, claims, options.checkoutHash);
    } else if (sd.keyBinding) {
      if (!holderKey) throw new Ap2Error('invalid_credential', 'The mandate has a key-binding JWT but no cnf key to bind it');
      verifyKeyBinding(sd, holderKey, { audience: 'credential-provider', nonce: options.nonce });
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
      ...claims,
    };
    if (kind === 'payment' && !payload.payment_id) throw new Ap2Error('invalid_receipt', 'A payment receipt needs a payment_id');
    for (const field of ['error', 'error_description', 'order_id', 'psp_confirmation_id']) {
      if (payload[field] === undefined) delete payload[field];
    }
    const alg = jwk.kty === 'EC' ? 'ES256' : jwk.kty === 'OKP' ? 'EdDSA' : 'RS256';
    return signJws(payload, privateKey(jwk), { alg, typ: 'JWT', kid: jwk.kid });
  }

  /** Verify a receipt this or another role issued. */
  verifyReceipt(receipt: string, options: { keys: Jwk[]; kind: 'checkout' | 'payment'; mandateHash?: string }): Record<string, unknown> {
    const jws = parseJws(receipt);
    verifyIssuer(jws, options.keys);
    checkTimeClaims(jws.payload, { now: this.now(), clockSkewSeconds: this.options.clockSkewSeconds });
    if (jws.payload.status !== 'Success' && jws.payload.status !== 'Error') throw new Ap2Error('invalid_receipt', 'A receipt has status Success or Error');
    if (options.mandateHash && jws.payload.reference !== options.mandateHash) throw new Ap2Error('invalid_receipt', 'The receipt references a different mandate');
    if (options.kind === 'payment' && typeof jws.payload.payment_id !== 'string') throw new Ap2Error('invalid_receipt', 'A payment receipt needs payment_id');
    return jws.payload;
  }
}

/** Read the total from a merchant checkout payload - minor units, explicit currency. */
export function readCheckoutTotal(checkout: Record<string, unknown>): Money {
  const totals = checkout.totals as { total?: number; currency?: string } | undefined;
  if (totals && typeof totals.total === 'number' && typeof totals.currency === 'string') {
    return { minor: totals.total, format: { code: totals.currency.toUpperCase(), decimals: decimalsFor(totals.currency) } };
  }
  const currency = checkout.currency;
  const major = checkout.total_price;
  if (typeof major === 'number' && typeof currency === 'string') {
    const decimals = decimalsFor(currency);
    if (!Number.isInteger(major * 10 ** decimals)) throw new Ap2Error('mismatched_terms', 'total_price has more precision than the currency allows');
    return { minor: Math.round(major * 10 ** decimals), format: { code: currency.toUpperCase(), decimals } };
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
  for (const item of input.items) total = total ? addMoney(total, { minor: item.unit.minor * item.quantity, format: item.unit.format }) : { minor: item.unit.minor * item.quantity, format: item.unit.format };
  if (!total) throw new Ap2Error('mismatched_terms', 'A checkout needs at least one item');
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
