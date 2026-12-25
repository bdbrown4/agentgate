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

import { randomUUID } from 'node:crypto';
import { minorDigits } from './iso4217.ts';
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
  /** Signers of the inner checkout JWT. Required when verifying a checkout.
   * Never inferred from the issuers of the buyer's mandates. */
  trustedMerchantKeys?: Jwk[];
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
  openCheckoutHashes: string[];
  openClaimHashes: string[];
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
  openClaimHashes: string[];
  receipt: string;
}

const decodeJwtPayload = (jwt: string): Record<string, unknown> => {
  const jws = parseJws(jwt);
  return jws.payload;
};

const sameMerchant = (a: Partial<Ap2Merchant>, b: Partial<Ap2Merchant>): boolean =>
  !!a && (a.id !== undefined ? typeof a.id === 'string' && !!a.id && a.id === b.id :
    typeof a.name === 'string' && !!a.name.trim() && typeof a.website === 'string' && !!a.website.trim() &&
      a.name === b.name && a.website === b.website);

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
  if (typeof date !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date.slice(0, 10)).toISOString().slice(0, 10) !== date.slice(0, 10)) {
    throw new Ap2Error('unresolved_constraint', 'Invalid date constraint');
  }
  return Date.parse(date);
}

function hiddenAlternative(p: (string | number | null)[]): boolean {
  if (p[0] !== 'constraints' || typeof p[1] !== 'number') return false;
  return (p.length === 4 && p[2] === 'allowed' && typeof p[3] === 'number') ||
    (p.length === 6 && p[2] === 'items' && typeof p[3] === 'number' &&
      p[4] === 'acceptable_items' && typeof p[5] === 'number');
}

/** Match the entire basket. Residual edges let a flexible choice move to
 * another item so that a later, more specific requirement can still fit. */
function coversBasket(lines: unknown, requested: unknown): boolean {
  if (!Array.isArray(lines) || !Array.isArray(requested) || !requested.length) return false;
  const quantity = (item: { quantity?: number }) => item?.quantity === undefined ? 1 : item.quantity;
  const stock = new Map<string, number>();
  let total = 0;
  for (const line of lines) {
    const units = quantity(line);
    if (typeof line?.id !== 'string' || !line.id || !Number.isSafeInteger(units) || units <= 0) return false;
    total += units;
    if (!Number.isSafeInteger(total)) return false;
    stock.set(line.id, (stock.get(line.id) ?? 0) + units);
  }
  const sink = requested.length + stock.size + 1;
  const graph = Array.from({ length:sink + 1 }, () => new Map<number, number>());
  const edge = (from: number, to: number, capacity: number) => {
    graph[from].set(to, capacity);
    graph[to].set(from, 0);
  };
  const slots = new Map<string, number>();
  for (const [id, count] of stock) {
    const slot = requested.length + slots.size + 1;
    slots.set(id, slot);
    edge(slot, sink, count);
  }
  let required = 0;
  for (const [i, line] of requested.entries()) {
    const need = quantity(line);
    if (!Number.isSafeInteger(need) || need <= 0 || !Array.isArray(line?.acceptable_items)) return false;
    required += need;
    if (required > total) return false;
    edge(0, i + 1, need);
    for (const candidate of line.acceptable_items) {
      if (typeof candidate?.id !== 'string' || !candidate.id) return false;
      const slot = slots.get(candidate.id);
      if (slot !== undefined) edge(i + 1, slot, need);
    }
  }
  if (required !== total) return false;
  // Quantities are capacities, never materialized as one entry per unit.
  while (required) {
    const parent = new Int32Array(graph.length).fill(-1);
    const queue = [0];
    parent[0] = 0;
    for (let i = 0; i < queue.length && parent[sink] < 0; i++) {
      for (const [to, capacity] of graph[queue[i]]) {
        if (parent[to] !== -1 || capacity <= 0) continue;
        parent[to] = queue[i];
        queue.push(to);
      }
    }
    if (parent[sink] < 0) return false;
    let flow = required;
    for (let v = sink; v; v = parent[v]) flow = Math.min(flow, graph[parent[v]].get(v)!);
    for (let v = sink; v; v = parent[v]) {
      const u = parent[v];
      graph[u].set(v, graph[u].get(v)! - flow);
      graph[v].set(u, graph[v].get(u)! + flow);
    }
    required -= flow;
  }
  return true;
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

function evaluateConstraints(kind: 'checkout' | 'payment', constraints: unknown[], closed: Record<string, unknown>, openHashes: string[], now: number): void {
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
      if (!payee || !allowed.some(candidate => sameMerchant(candidate, payee))) {
        throw new Ap2Error('unresolved_constraint', 'payee is not allowed');
      }
    } else if (type === 'payment.reference') {
      if (kind !== 'payment' || !Array.isArray(openHashes) || typeof entry.conditional_transaction_id !== 'string' ||
          !openHashes.includes(entry.conditional_transaction_id)) {
        throw new Ap2Error('unresolved_constraint', 'payment.reference must identify a verified open checkout');
      }
    } else if (type === 'payment.execution_date') {
      const date = closed.execution_date === undefined ? now : dateValue(closed.execution_date);
      if (entry.not_before === undefined && entry.not_after === undefined) throw new Ap2Error('unresolved_constraint', 'Empty date constraint');
      if (entry.not_before !== undefined && Math.min(date, now) < dateValue(entry.not_before)) throw new Ap2Error('unresolved_constraint', 'execution date before not_before');
      if (entry.not_after !== undefined && Math.max(date, now) > dateValue(entry.not_after)) throw new Ap2Error('unresolved_constraint', 'execution date after not_after');
    } else if (type === 'checkout.allowed_merchants') {
      const merchant = closed.merchant as { id?: string; name?: string } | undefined;
      const allowed = Array.isArray(entry.allowed) ? entry.allowed as { id?: string; name?: string }[] : [];
      if (!merchant || !allowed.some(candidate => sameMerchant(candidate, merchant))) {
        throw new Ap2Error('unresolved_constraint', 'merchant is not allowed');
      }
    } else if (type === 'checkout.line_items') {
      if (!coversBasket(closed.line_items, entry.items)) {
        throw new Ap2Error('unresolved_constraint', 'checkout.line_items constraint cannot be satisfied');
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

  /** AgentGate's experimental flat profile: a separate ordered list of open
   * presentations and one closed presentation, never a nested delegate_payload. */
  private evidence(kind: 'checkout' | 'payment', presentation: string, opens?: string[], nonce?: string) {
    const checkout = kind === 'checkout';
    const audience = checkout ? this.options.merchant.id : 'credential-provider';
    let keys = checkout ? this.options.trustedCheckoutKeys : this.options.trustedPaymentKeys ?? this.options.trustedCheckoutKeys;
    let holder: Jwk | undefined;
    const openHashes: string[] = [], openClaimHashes: string[] = [];
    const constraints: unknown[] = [], fixed: Record<string, unknown>[] = [];
    const verified = (sd: SdJwt) => {
      verifyIssuer(sd.issuer, keys);
      this.verifyTimes(sd.issuer.payload);
      const expanded = expandSdJwt(sd);
      const { claims } = expanded;
      this.verifyTimes(claims);
      if (claims.aud !== undefined && claims.aud !== audience) throw new Ap2Error('invalid_mandate', 'Wrong mandate audience');
      if (claims.sd_hash !== openHashes.at(-1)) throw new Ap2Error('invalid_mandate', 'Missing or incorrect parent mandate digest');
      if (claims.delegate_payload !== undefined) throw new Ap2Error('unsupported_mode', 'Nested AP2 delegates are unsupported');
      return expanded;
    };
    if (opens !== undefined && !Array.isArray(opens)) throw new Ap2Error('invalid_mandate', 'Invalid open mandate list');
    for (const raw of opens ?? []) {
      const sd = parseSdJwt(raw);
      const { claims, undisclosedPaths } = verified(sd);
      if (sd.keyBinding || claims.vct !== (checkout ? AP2_VERSIONS.checkoutOpen : AP2_VERSIONS.paymentOpen)) {
        throw new Ap2Error('invalid_mandate', 'Expected an open mandate');
      }
      // Hidden alternatives only narrow an allowlist. A hidden object key,
      // grant, or constraint could relax it and must never be ignored.
      if (undisclosedPaths.some(p => !hiddenAlternative(p)) ||
          (claims.constraints !== undefined && !Array.isArray(claims.constraints))) {
        throw new Ap2Error('unresolved_constraint', 'Open mandate constraints must be disclosed');
      }
      holder = (claims.cnf as { jwk?: Jwk })?.jwk;
      if (!holder || !keyAlgorithm(holder, 'verify')) throw new Ap2Error('invalid_credential', 'Missing holder key');
      keys = [holder];
      for (const rule of (claims.constraints ?? []) as unknown[]) constraints.push(rule);
      if (!checkout) fixed.push(claims);
      openHashes.push(sdHash(sd));
      openClaimHashes.push(sha256b64(sd.issuer.compact));
    }

    const sd = parseSdJwt(presentation);
    const { claims, undisclosed } = verified(sd);
    if (claims.vct !== (checkout ? AP2_VERSIONS.checkoutClosed : AP2_VERSIONS.paymentClosed)) {
      throw new Ap2Error('invalid_mandate', 'Unexpected closed mandate type');
    }
    const mode = holder ? 'delegated' as const : 'direct' as const;
    if (!holder && !sd.keyBinding && claims.aud !== undefined) {
      throw new Ap2Error('unsupported_mode', 'This mandate needs its open-mandate chain');
    }
    if (holder || sd.keyBinding || nonce !== undefined || claims.cnf !== undefined || undisclosed.length) {
      const key = holder ?? (claims.cnf as { jwk?: Jwk })?.jwk;
      if (!key) throw new Ap2Error('invalid_credential', 'Key binding requires a holder key');
      verifyKeyBinding(sd, key, { audience, nonce, now:this.now(), clockSkewSeconds:this.options.clockSkewSeconds });
    }
    for (const open of fixed) {
      for (const field of ['payment_amount', 'payee', 'payment_instrument', 'pisp', 'execution_date']) {
        if (Object.hasOwn(open, field) && (!Object.hasOwn(claims, field) || jcs(open[field]) !== jcs(claims[field]))) {
          throw new Ap2Error('unresolved_constraint', 'Fixed payment terms differ');
        }
      }
    }
    return { sd, claims, mode, constraints, openHashes, openClaimHashes };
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
    const { sd, claims, mode, constraints, openHashes, openClaimHashes } =
      this.evidence('checkout', presentation, options.openMandates, options.nonce);
    const checkoutJwt = claims.checkout_jwt;
    if (typeof checkoutJwt !== 'string') throw new Ap2Error('invalid_mandate', 'The mandate discloses no checkout_jwt');
    if (checkoutJwt !== options.checkoutJwt) throw new Ap2Error('mismatched_terms', 'The mandate is bound to a different checkout JWT');
    const expectedHash = sha256b64(options.checkoutJwt);
    if (claims.checkout_hash !== expectedHash) throw new Ap2Error('mismatched_terms', 'checkout_hash does not match the signed checkout JWT');
    verifyIssuer(parseJws(options.checkoutJwt), this.options.trustedMerchantKeys ?? []);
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

    evaluateConstraints('checkout', constraints, checkout, [], this.now());

    const receipt = this.issueReceipt('checkout', {
      status: 'Success',
      reference: sdHash(sd),
      order_id: typeof checkout.order_id === 'string' ? checkout.order_id : undefined,
    });
    return { checkoutJwt: options.checkoutJwt, checkoutHash: expectedHash, checkout, mode, openCheckoutHashes: openHashes, openClaimHashes, receipt };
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
    /** From verification of this same checkout, never from a client. */
    openCheckoutHashes?: string[];
    nonce?: string;
  }): Promise<PaymentVerification> {
    assertMoney(options.amount);
    if (!sameMerchant(options.payee, this.options.merchant) || options.amount.format.network !== undefined ||
        options.amount.format.decimals !== decimalsFor(options.amount.format.code)) {
      throw new Ap2Error('mismatched_terms', 'The configured payee or currency precision differs');
    }
    const { sd, claims, mode, constraints, openClaimHashes } =
      this.evidence('payment', presentation, options.openMandates, options.nonce);
    if (claims.transaction_id !== options.checkoutHash) {
      throw new Ap2Error('mismatched_terms', 'The payment mandate is bound to a different checkout');
    }
    const payee = claims.payee as { id?: string; name?: string } | undefined;
    if (!payee || !sameMerchant(payee, options.payee)) throw new Ap2Error('mismatched_terms', 'The payment mandate names a different payee');
    const amount = claims.payment_amount as { amount?: number; currency?: string } | undefined;
    if (!amount || amount.amount !== options.amount.minor || amount.currency !== options.amount.format.code) {
      throw new Ap2Error('mismatched_terms', `The payment mandate amount ${amount?.amount} ${amount?.currency} is not ${options.amount.minor} ${options.amount.format.code}`);
    }

    if (claims.execution_date !== undefined && dateValue(claims.execution_date) > this.now()) {
      throw new Ap2Error('unresolved_constraint', 'The mandate is for a future payment');
    }
    evaluateConstraints('payment', constraints, claims, options.openCheckoutHashes ?? [], this.now());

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
    return { checkoutHash: options.checkoutHash, payee: options.payee, amount: options.amount, mode, openClaimHashes, verifiedBy, reference, receipt };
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
  try { return minorDigits(code); }
  catch { throw new Ap2Error('mismatched_terms', 'Unsupported checkout currency'); }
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
  const iat = Math.floor(Date.now() / 1000);
  return {
    jti: randomUUID(),
    order_id: input.orderId,
    merchant: input.merchant,
    line_items: input.items.map((item) => ({ id: item.id, product: { id: item.id, title: item.title ?? item.id }, quantity: item.quantity })),
    totals: { total: total.minor, currency },
    currency,
    iat, exp: iat + 600,
  };
}

export { jcs, thumbprint, fromBase64url };
export type { Jwk, SdJwt };
