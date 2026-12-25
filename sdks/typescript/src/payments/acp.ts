// ── Payments: Agentic Commerce Protocol (ACP) 2026-04-17 ─────────────
//
// The merchant side of the ACP checkout-session lifecycle, served by the
// gateway only when a host configures it:
//
//   POST /checkout_sessions                  create (host-priced)
//   GET  /checkout_sessions/{id}             read the owner's session
//   POST /checkout_sessions/{id}             update (recalculate totals)
//   POST /checkout_sessions/{id}/complete    authorize + pay + create order
//   POST /checkout_sessions/{id}/cancel      cancel before completion
//
// Contracts honored (pinned snapshot `spec/2026-04-17` of the official
// OpenAPI): `Authorization`, required `API-Version`, required
// `Idempotency-Key` on POSTs with cached replay (`Idempotent-Replayed`),
// `in-flight` and payload-mismatch conflicts, the `Error` envelope, and
// the `CheckoutSession` / `CheckoutSessionWithOrder` shapes.
//
// Prices, inventory, handlers and orders belong to the merchant host.
// The payment itself goes through the SAME PaymentsEngine as the other
// surfaces, so ToolPolicy, authenticated approvals, the spend budget and
// the OperationJournal cannot be bypassed by choosing ACP.
//
// AP2: when the engine has an AP2 verifier, `complete` must carry
// Checkout and Payment Mandates bound to the session's own signed
// checkout. An ordinary ACP request never silently bypasses that.

import { json } from '../types.ts';
import { hashArguments, stableStringify } from '../approval.ts';
import { parseJsonObject } from '../strict-json.ts';
import { randomUUID } from 'node:crypto';
import type { AgentGateway } from '../gateway.ts';
import type { StateStore } from '../state.ts';
import { assertMoney, money, moneyFormat, type Money } from './money.ts';
import { minorDigits } from './iso4217.ts';
import { CheckoutLease, CheckoutLeaseLost } from './acp-lease.ts';
import { sha256b64 } from './jose.ts';
import { sandboxTestSecret } from './sandbox.ts';
import type { PayInput, PaymentOutcome, PaymentsEngine } from './engine.ts';

export const ACP_SNAPSHOT = '2026-04-17';
/** Versions this surface answers to. The snapshot is the supported one. */
export const ACP_SUPPORTED_VERSIONS: readonly string[] = ['2026-04-17', '2026-01-16'];

// ── wire types ───────────────────────────────────────────────────────

export interface AcpItem { id: string; quantity: number }

export interface AcpLineItem {
  id: string;
  item: { id: string };
  name?: string;
  quantity: number;
  unit_amount: number;
  totals: AcpTotal[];
}

/** One cost-breakdown line, per the official schema's Total. */
export interface AcpTotal {
  type: 'items_base_amount' | 'items_discount' | 'subtotal' | 'discount' | 'fulfillment' | 'tax' | 'fee' | 'gift_wrap' | 'tip' | 'store_credit' | 'total' | 'amount_refunded';
  display_text: string;
  amount: number;
  description?: string;
}

/** The money as the merchant quoted it; validated before it becomes a session. */
export interface AcpTotals {
  currency: string;
  subtotal: number;
  tax?: number;
  shipping?: number;
  discount?: number;
  total: number;
}

export interface AcpMessage {
  type: 'info' | 'warning' | 'error';
  code?: string;
  resolution?: 'recoverable' | 'requires_buyer_input' | 'requires_buyer_review';
  content_type: 'plain';
  content: string;
}

export type AcpStatus =
  | 'incomplete' | 'not_ready_for_payment' | 'requires_escalation'
  | 'authentication_required' | 'ready_for_payment' | 'pending_approval'
  | 'complete_in_progress' | 'completed' | 'canceled' | 'in_progress' | 'expired';

export interface AcpSession {
  id: string;
  /** Protocol metadata, as the official schema requires on every session. */
  protocol: { version: string };
  status: AcpStatus;
  currency: string;
  line_items: AcpLineItem[];
  totals: AcpTotal[];
  fulfillment_options: unknown[];
  messages: AcpMessage[];
  links: { type: string; url: string }[];
  capabilities: Record<string, unknown>;
  buyer?: Record<string, unknown>;
  fulfillment_details?: Record<string, unknown>;
  selected_fulfillment_options?: unknown[];
  created_at: string;
  updated_at: string;
  expires_at?: string;
  metadata?: Record<string, string>;
  /**
   * AgentGate extension: the merchant-signed checkout JWT an AP2 agent binds
   * its mandates to. Present only when the merchant host can sign.
   */
  ap2_checkout_jwt?: string;
}

export interface AcpOrder {
  id: string;
  /** Required by the official Order schema. */
  checkout_session_id: string;
  /** Required by the official Order schema. */
  permalink_url: string;
  order_number?: string;
  status: string;
  line_items: { id: string; title: string; quantity: { ordered: number; current: number; fulfilled?: number } }[];
  totals: AcpTotal[];
}

export interface AcpErrorBody {
  type: 'invalid_request' | 'processing_error' | 'service_unavailable';
  code: string;
  message: string;
  param?: string;
}

export interface AcpPaymentHandler {
  id: string;
  name: string;
  /** YYYY-MM-DD, per the official PaymentHandler. */
  version: string;
  /** URL to the handler specification. */
  spec: string;
  requires_delegate_payment: boolean;
  requires_pci_compliance: boolean;
  psp: string;
  /** URL to the JSON Schema for handler configuration. */
  config_schema: string;
  /** URLs to JSON Schemas for accepted payment instruments. */
  instrument_schemas: string[];
  config: Record<string, unknown>;
}

/** The immutable terms an AP2 Checkout Mandate binds to. */
export interface AcpCheckoutTerms {
  id: string;
  merchant: string;
  currency: string;
  line_items: { id: string; quantity: number; unit_amount: number; subtotal: number }[];
  total: number;
  revision: number;
}

/** What the merchant host owns: pricing, handlers, tokens and orders. */
/** What a merchant host prices: the gateway adds the wire fields. */
export interface AcpPricedItem {
  id: string;
  name?: string;
  quantity: number;
  unit_amount: number;
}

/** A validated choice of an advertised option. An empty itemIds list applies to the cart. */
export interface AcpFulfillmentSelection { optionId: string; type: string; itemIds: string[] }

export interface AcpMerchantHost {
  /** Merchant name bound into payment terms and AP2 checkouts. */
  name: string;
  currency: string;
  /**
   * Return one priced row per requested line. Preserve duplicate lines, IDs
   * and quantities. Ignore all caller prices. Order may differ.
   */
  lineItems(items: AcpItem[]): Promise<AcpPricedItem[]> | AcpPricedItem[];
  /** Recalculate every total from merchant prices and validated fulfillment. */
  totals(lineItems: AcpPricedItem[], selections: AcpFulfillmentSelection[]): Promise<AcpTotals> | AcpTotals;
  handlers(): AcpPaymentHandler[];
  fulfillmentOptions?(): unknown[];
  /**
   * Check a tokenized handler credential WITHOUT any side effect. Optional:
   * when present it runs before consent, budget and policy; redemption is the
   * only state change and runs only after the payment is authorized.
   */
  validateToken?(input: { handlerId: string; token: string; principalId: string; amount: Money; session: AcpSession }): Promise<void> | void;
  /**
   * Redeem a tokenized handler credential. The raw token must never be
   * stored or returned: only a safe reference leaves this call.
   */
  redeemToken(input: { handlerId: string; token: string; principalId: string; amount: Money; session: AcpSession }): Promise<{ reference: string }>;
  /** Sign the checkout terms as the merchant (for AP2 mandate binding). */
  signCheckout?(terms: AcpCheckoutTerms): Promise<string> | string;
  createOrder(input: { session: AcpSession; payment: { reference: string; operationId: string } }): Promise<AcpOrder> | AcpOrder;
  getOrder?(orderId: string): Promise<AcpOrder | undefined> | AcpOrder | undefined;
}

// ── stored records ──────────────────────────────────────────────────

interface AcpSessionRecord {
  session: AcpSession;
  principalId: string;
  /** Bumped whenever the priced terms change; an old decision never applies. */
  revision: number;
  /** Advance only after a definitive failure. Never advance on a lost response. */
  paymentAttempt?: number;
  /** The merchant-signed checkout for AP2, when the host can sign. */
  checkoutJwt?: string;
  order?: AcpOrder;
  /**
   * The redeemed payment token. Kept so a retry after a paid-but-order-failed
   * completion reuses the redemption instead of redeeming (or failing on) an
   * already-spent token a second time.
   */
  redemption?: { reference: string };
  createdAt: number;
}

interface IdempotencyRecord {
  requestHash: string;
  /** For complete: the session revision the cached result belongs to. */
  revision?: number;
  status: number;
  body: unknown;
  headers: Record<string, string>;
  createdAt: number;
}

// ── the surface ────────────────────────────────────────────────────

export interface AcpSurfaceOptions {
  engine: PaymentsEngine;
  merchant: AcpMerchantHost;
  /** Shared state: sessions and idempotency records survive a restart. */
  store: StateStore;
  /** Route prefix. Default '/checkout_sessions'. */
  prefix?: string;
  /** Refuse a complete without AP2 mandates even before the engine sees it. */
  requireAp2?: boolean;
  /**
   * Map an ACP payment handler to the engine payment method id.
   * Default: the handler id. Return undefined when no method can serve it.
   */
  method?: (handler: AcpPaymentHandler) => string | undefined;
  now?: () => number;
  sessionTtlSeconds?: number;
  idempotencyTtlSeconds?: number;
}

class InvalidCheckout extends Error {}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function selections(raw: unknown, offered: unknown[], items: AcpItem[]): AcpFulfillmentSelection[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > offered.length) throw new InvalidCheckout('Invalid fulfillment options');
  const seen = new Set<string>(), assigned = new Set<string>(), known = new Set(items.map(i => i.id));
  return raw.map(choice => {
    const legacy = typeof choice === 'string';
    const kind = object(choice) && typeof choice.type === 'string' ? choice.type : undefined;
    const details = kind && object(choice) && Object.hasOwn(choice, kind) ? choice[kind] : undefined;
    const id = legacy ? choice : object(details) && details.option_id;
    if (typeof id !== 'string' || !id || seen.has(id)) throw new InvalidCheckout('Invalid fulfillment selection');
    seen.add(id);
    const matches = offered.filter(o => object(o) && o.id === id);
    const option = matches[0];
    if (matches.length !== 1 || !object(option) || typeof option.type !== 'string' || (!legacy && kind !== option.type)) {
      throw new InvalidCheckout('Unknown fulfillment option');
    }
    const itemIds: string[] = [];
    if (object(details) && 'item_ids' in details) {
      const ids = details.item_ids;
      if (!Array.isArray(ids) || !ids.length) throw new InvalidCheckout('Expected item IDs for fulfillment');
      for (const key of ids) {
        if (typeof key !== 'string' || !known.has(key) || assigned.has(key)) {
          throw new InvalidCheckout('An item must exist and may only be assigned once');
        }
        assigned.add(key);
        itemIds.push(key);
      }
    }
    return { type: option.type, optionId: id, itemIds };
  });
}

function report(stage: string, error: unknown, sessionId?: string, operationId?: string, secret?: string): void {
  let detail = error instanceof Error ? error.message : 'Merchant callback failed';
  if (secret) detail = detail.replaceAll(secret, '[credential]');
  console.error('[agentgate] ACP', JSON.stringify({ stage, sessionId, operationId, detail: detail.slice(0, 512) }));
}

function checkoutFailure(error: unknown, id?: string): Response {
  if (error instanceof CheckoutLeaseLost) return acpError(409, 'invalid_request', 'payment_in_progress', 'A checkout request is still in progress');
  if (error instanceof InvalidCheckout) return acpError(400, 'invalid_request', 'invalid_checkout', error.message);
  report('prepare', error, id);
  return acpError(400, 'invalid_request', 'invalid_checkout', 'The merchant could not price or sign the requested checkout');
}

function acpError(status: number, type: AcpErrorBody['type'], code: string, message: string, param?: string): Response {
  const body: AcpErrorBody = { type, code, message, ...(param ? { param } : {}) };
  return json(body, status);
}

export class AcpSurface {
  readonly options: AcpSurfaceOptions;
  private readonly store: StateStore;
  private readonly prefix: string;

  constructor(options: AcpSurfaceOptions) {
    this.options = options;
    this.store = options.store;
    this.prefix = options.prefix ?? '/checkout_sessions';
    if (!this.store.add || !this.store.compareAndSet) throw new Error('ACP requires atomic add and compareAndSet');
    this.format();
    if (options.requireAp2 && !options.engine.requiresAp2) {
      throw new Error('requireAp2 needs an AP2 verifier on the engine - ACP never verifies mandates itself');
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private iso(ms: number): string { return new Date(ms).toISOString(); }
  private format(): ReturnType<typeof moneyFormat> {
    const code = this.options.merchant.currency;
    return moneyFormat(code, minorDigits(code));
  }

  private sessionKey(id: string): string { return `acp:session:${id}`; }

  async load(id: string): Promise<AcpSessionRecord | undefined> {
    return this.store.get<AcpSessionRecord>(this.sessionKey(id));
  }

  async save(record: AcpSessionRecord, expected?: AcpSessionRecord): Promise<void> {
    const key = this.sessionKey(record.session.id);
    const normal = this.options.sessionTtlSeconds ?? 86400;
    const ttl = record.session.status === 'complete_in_progress' ? Math.max(normal, 86400) : normal;
    const bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes) > 1_048_576) throw new InvalidCheckout('Checkout exceeds the session size limit');
    const value = JSON.parse(bytes) as AcpSessionRecord;
    if (!expected) return this.store.set(key, value, ttl);
    if (!await this.store.compareAndSet!(key, expected, value, ttl)) throw new CheckoutLeaseLost();
  }

  /** Price and total from the host; validates that the totals add up. */
  private async price(items: AcpItem[], offered: unknown[], selected: unknown): Promise<{ lineItems: AcpLineItem[]; totals: AcpTotal[] }> {
    if (!Array.isArray(items) || items.length === 0 || items.length > 500) throw new InvalidCheckout('line_items must have between 1 and 500 items');
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || !item.id) throw new InvalidCheckout('each line item needs an id');
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) throw new InvalidCheckout('each line item needs an integer quantity 1-1000');
    }
    const selectedOptions = selections(selected, offered, items);
    const lineItems = await this.options.merchant.lineItems(items.map(({ id, quantity }) => ({ id, quantity })));
    if (!Array.isArray(lineItems) || lineItems.length === 0) throw new Error('the merchant priced no line items');
    const basket = (lines: AcpItem[]) => lines.map(({ id, quantity }) => JSON.stringify([id, quantity])).sort();
    if (JSON.stringify(basket(items)) !== JSON.stringify(basket(lineItems))) {
      throw new Error('the merchant priced different line items');
    }
    for (const line of lineItems) {
      if (!Number.isSafeInteger(line.unit_amount) || line.unit_amount < 0) throw new Error('unit_amount must be a non-negative integer in minor units');
    }
    const totals = await this.options.merchant.totals(structuredClone(lineItems), selectedOptions);
    assertMoney(money(totals.total, moneyFormat(totals.currency, minorDigits(totals.currency))));
    for (const amount of [totals.subtotal, totals.tax ?? 0, totals.shipping ?? 0, totals.discount ?? 0]) {
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid total component');
    }
    const subtotalOf = (line: AcpPricedItem) => line.unit_amount * line.quantity;
    const subtotal = lineItems.reduce((sum, line) => sum + subtotalOf(line), 0);
    if (totals.subtotal !== subtotal) throw new Error('totals.subtotal does not equal the sum of the line items');
    const expected = subtotal + (totals.tax ?? 0) + (totals.shipping ?? 0) - (totals.discount ?? 0);
    if (totals.total !== expected) throw new Error(`totals.total ${totals.total} is not subtotal + tax + shipping - discount (${expected})`);
    if (totals.currency !== this.options.merchant.currency) throw new Error(`totals currency '${totals.currency}' is not the merchant currency`);
    // The wire shape is the official schema's Total[] (not an object), and
    // every line item carries its own totals - both are required fields.
    const priced = lineItems.map((line) => ({
      id: line.id,
      item: { id: line.id },
      ...(line.name !== undefined ? { name: line.name } : {}),
      quantity: line.quantity,
      unit_amount: line.unit_amount,
      totals: [
        { type: 'items_base_amount' as const, display_text: 'Item(s) total', amount: subtotalOf(line) },
        { type: 'total' as const, display_text: 'Total', amount: subtotalOf(line) },
      ],
    }));
    const totalsLines: AcpTotal[] = [
      { type: 'items_base_amount', display_text: 'Item(s) total', amount: subtotal },
      ...(totals.discount ? [{ type: 'discount' as const, display_text: 'Discount', amount: -totals.discount }] : []),
      { type: 'subtotal', display_text: 'Subtotal', amount: subtotal - (totals.discount ?? 0) },
      ...(totals.shipping ? [{ type: 'fulfillment' as const, display_text: 'Fulfillment', amount: totals.shipping }] : []),
      ...(totals.tax ? [{ type: 'tax' as const, display_text: 'Tax', amount: totals.tax }] : []),
      { type: 'total', display_text: 'Total', amount: totals.total },
    ];
    return { lineItems: priced, totals: totalsLines };
  }

  /** The 'total' line of a session's totals, in minor units. */
  private totalOf(session: AcpSession): number {
    return session.totals.find((line) => line.type === 'total')?.amount ?? 0;
  }

  private initialStatus(record: { session: AcpSession }): AcpStatus {
    if (record.session.line_items.length === 0) return 'incomplete';
    if (this.options.merchant.handlers().length === 0) return 'not_ready_for_payment';
    return 'ready_for_payment';
  }

  private async signTerms(record: AcpSessionRecord): Promise<string | undefined> {
    if (!this.options.merchant.signCheckout) return undefined;
    return this.options.merchant.signCheckout({
      id: record.session.id,
      merchant: this.options.merchant.name,
      currency: record.session.currency,
      line_items: record.session.line_items.map((line) => ({ id: line.id, quantity: line.quantity, unit_amount: line.unit_amount, subtotal: line.unit_amount * line.quantity })),
      total: this.totalOf(record.session),
      revision: record.revision,
    });
  }

  private newId(prefix: string): string {
    return `${prefix}_${randomUUID()}`;
  }
}

// ── mounting on the gateway ────────────────────────────────────────

export function mountAcp(gateway: AgentGateway, options: AcpSurfaceOptions): AcpSurface {
  const surface = new AcpSurface(options);
  const prefix = options.prefix ?? '/checkout_sessions';
  const store = options.store;
  const merchant = options.merchant;
  const engine = options.engine;
  const now = () => surface['now']();
  const iso = (ms: number) => surface['iso'](ms);
  const format = () => surface['format']();

  // ── request plumbing ──
  type AcpContext = {
    principal: { id: string; name: string; scopes: string[] }; body: Record<string, unknown>; idem: string;
  } & ({ replay: Response; lease?: never } | { replay?: never; lease: CheckoutLease });

  const sessionTail = (req: Request) => {
    const raw = new URL(req.url).pathname.slice(gateway.path(prefix).length).replace(/^\/+/, '');
    if (/%2f/i.test(raw)) return undefined;
    try { return decodeURIComponent(raw); } catch { return undefined; }
  };
  const versionCheck = (req: Request): Response | undefined => {
    const version = req.headers.get('api-version');
    if (!version) return acpError(400, 'invalid_request', 'api_version_required', 'API-Version header is required');
    if (!ACP_SUPPORTED_VERSIONS.includes(version)) {
      return acpError(400, 'invalid_request', 'unsupported_api_version', `API-Version '${version}' is not supported; supported: ${ACP_SUPPORTED_VERSIONS.join(', ')}`);
    }
    return undefined;
  };

  // Bind retries to the caller and the exact session. Encode client keys so
  // they cannot overlap the claim suffix. JSON object order is immaterial.
  const idemKey = (principalId: string, endpoint: string, idem: string, id = '') =>
    `acp:v2:idem:${hashArguments([principalId,endpoint,id])}:${encodeURIComponent(idem)}`;
  const hashBody = (body: unknown) => hashArguments(body);
  const sameBody = (stored: string, body: unknown) =>
    stored === hashBody(body) || stored === sha256b64(JSON.stringify(body)) || stored === JSON.stringify(body);
  type Marker = { processing: true; requestHash: string; at: number; owner: string };
  type Released = { status: 'released' };
  const busy = () => json({ type: 'invalid_request', code: 'idempotency_in_flight', message: 'A request with this Idempotency-Key is currently being processed' }, 409, { 'Retry-After': '1' });

  /** Begin an idempotent POST: replay a cached response or claim the key. */
  const beginIdempotent = async (principalId: string, endpoint: string, idem: string, body: unknown, id: string): Promise<{ replay: IdempotencyRecord } | { lease: CheckoutLease } | Response> => {
    const key = idemKey(principalId, endpoint, idem, id);
    const requestHash = hashBody(body);
    const read = (record: IdempotencyRecord | Marker) => {
      if ('processing' in record) return busy();
      if (!sameBody(record.requestHash, body)) {
        return acpError(422, 'invalid_request', 'idempotency_conflict', 'Idempotency-Key has already been used with a different request body');
      }
      return { replay: record };
    };
    const available = (row: IdempotencyRecord | Marker | Released | undefined): row is IdempotencyRecord | Marker =>
      !!row && !('status' in row && row.status === 'released');
    const existing = await store.get<IdempotencyRecord | Marker | Released>(key);
    if (available(existing)) return read(existing);
    // Earlier releases used a delimiter-separated key without a session.
    // Reuse a cached success only after checking its authoritative owner.
    const prior = await store.get<IdempotencyRecord | Marker>(`acp:idem:${principalId}:${endpoint}:${idem}`);
    if (prior && typeof prior === 'object') {
      if ('processing' in prior) return busy();
      const oldId = (prior.body as { id?: string } | null)?.id;
      if (typeof oldId === 'string' && (!id || oldId === id) &&
          (await surface.load(oldId))?.principalId === principalId) return read(prior);
    }
    const lease = await CheckoutLease.acquire(store, key, { processing: true, requestHash, at: now() });
    if (lease) return { lease };
    const raced = await store.get<IdempotencyRecord | Marker | Released>(key);
    return available(raced) ? read(raced) : busy();
  };

  const finishIdempotent = async (lease: CheckoutLease, requestHash: string, status: number, body: unknown, headers: Record<string, string> = {}, revision?: number): Promise<void> => {
    await lease.finish({ requestHash, revision, status, body, headers, createdAt: now() }, options.idempotencyTtlSeconds ?? 86400);
  };

  const replayOf = (record: IdempotencyRecord): Response =>
    json(record.body, record.status, { ...record.headers, 'Idempotent-Replayed': 'true' });

  /** Common auth + version + idempotency for a POST. */
  const preparePost = async (req: Request, endpoint: string, resolveAuth: () => ReturnType<AgentGateway['requireAuth']>, id = ''): Promise<AcpContext | Response> => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const versionError = versionCheck(req);
    if (versionError) return versionError;
    const idem = req.headers.get('idempotency-key');
    if (!idem) return acpError(400, 'invalid_request', 'idempotency_key_required', 'Idempotency-Key header is required');
    if (idem.length > 255) return acpError(400, 'invalid_request', 'idempotency_key_invalid', 'Idempotency-Key is longer than 255 characters');
    let body: Record<string, unknown>;
    try {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > 1_048_576) return acpError(400, 'invalid_request', 'invalid_checkout', 'Checkout exceeds the size limit');
      body = parseJsonObject(bytes);
      if (body.buyer !== undefined && !object(body.buyer)) return acpError(400, 'invalid_request', 'invalid_buyer', 'Expected a buyer object');
      hashBody(body);
    } catch {
      return acpError(400, 'invalid_request', 'invalid_json', 'Expected a JSON body');
    }
    const denied = requireScope(auth.principal, endpoint === 'complete' ? 'pay' : 'read');
    if (denied) return denied;
    const begun = await beginIdempotent(auth.principal.id, endpoint, idem, body, id);
    if (begun instanceof Response) return begun;
    const principal = auth.principal as AcpContext['principal'];
    if ('replay' in begun) return { principal, body, idem, replay: replayOf(begun.replay) };
    return { principal, body, idem, lease: begun.lease };
  };

  const requireScope = (principal: { scopes: string[] }, action: 'read' | 'pay'): Response | undefined => {
    const need = action === 'pay' ? 'payments:pay' : 'payments:read';
    // A pay scope implies nothing about reading another principal's data, but
    // a principal that may spend may also read its own session.
    if (action === 'pay' && !principal.scopes.includes(need) && principal.scopes.includes('payments:read')) {
      return acpError(403, 'invalid_request', 'insufficient_scope', `This action needs the '${need}' scope`);
    }
    if (!principal.scopes.includes(need) && !(action === 'read' && principal.scopes.includes('payments:pay'))) {
      return acpError(403, 'invalid_request', 'insufficient_scope', `This action needs the '${need}' scope`);
    }
    return undefined;
  };

  const sessionResponse = (record: AcpSessionRecord): AcpSession & { order?: AcpOrder } => ({
    ...record.session,
    ...(record.checkoutJwt ? { ap2_checkout_jwt: record.checkoutJwt } : {}),
    ...(record.order ? { order: record.order } : {}),
  });

  // ── POST /checkout_sessions ──
  gateway.authRoute('POST', gateway.path(prefix), async (req, resolveAuth) => {
    const ctx = await preparePost(req, 'create', resolveAuth);
    if (ctx instanceof Response) return ctx;
    if (ctx.replay) return ctx.replay;
    const createKey = ctx.lease;
    try {
    const body = ctx.body;
    try {
      const rawItems = body.line_items;
      if (!Array.isArray(rawItems)) return acpError(400, 'invalid_request', 'missing_line_items', 'line_items is required', '$.line_items');
      const offered = merchant.fulfillmentOptions?.() ?? [];
      const { lineItems, totals } = await surface['price'](rawItems as AcpItem[], offered, body.selected_fulfillment_options);
      const ts = now();
      const id = surface['newId']('cs');
      const session: AcpSession = {
        id,
        protocol: { version: ACP_SNAPSHOT },
        status: 'incomplete',
        currency: merchant.currency,
        line_items: lineItems,
        totals,
        fulfillment_options: offered,
        selected_fulfillment_options: body.selected_fulfillment_options as unknown[] | undefined,
        messages: [],
        links: [],
        capabilities: { payment: { handlers: merchant.handlers() } },
        buyer: (body.buyer as Record<string, unknown>) ?? undefined,
        fulfillment_details: (body.fulfillment_details as Record<string, unknown>) ?? undefined,
        created_at: iso(ts),
        updated_at: iso(ts),
        expires_at: iso(ts + (options.sessionTtlSeconds ?? 24 * 3600) * 1000),
        metadata: (body.metadata as Record<string, string>) ?? undefined,
      };
      const record: AcpSessionRecord = { session, principalId: ctx.principal.id, revision: 1, createdAt: ts };
      session.status = surface['initialStatus'](record);
      record.checkoutJwt = await surface['signTerms'](record);
      await createKey.check();
      await surface.save(record);
      await finishIdempotent(createKey, hashBody(body), 201, sessionResponse(record), { 'Idempotency-Key': ctx.idem, 'Request-Id': req.headers.get('request-id') ?? '' });
      return json(sessionResponse(record), 201, { 'Idempotency-Key': ctx.idem, ...(req.headers.get('request-id') ? { 'Request-Id': req.headers.get('request-id')! } : {}) });
    } catch (error) {
      return checkoutFailure(error);
    }
    } finally {
      await createKey.release();
    }
  });

  // ── GET /checkout_sessions/{id} ──
  gateway.authRoute('GET', gateway.path(`${prefix}/*`), async (req, resolveAuth) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const versionError = versionCheck(req);
    if (versionError) return versionError;
    const denied = requireScope(auth.principal, 'read');
    if (denied) return denied;
    const id = sessionTail(req);
    if (!id || id.includes('/')) return acpError(400, 'invalid_request', 'invalid_session_id', 'A single checkout session id is required');
    const record = await surface.load(id);
    // Another principal's session does not exist for us.
    if (!record || record.principalId !== auth.principal.id) return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
    return json(sessionResponse(record), 200);
  });

  // ── POST /checkout_sessions/{id}[ /complete | /cancel ] ──
  gateway.authRoute('POST', gateway.path(`${prefix}/*`), async (req, resolveAuth) => {
    const tail = sessionTail(req);
    if (tail === undefined) return acpError(400, 'invalid_request', 'invalid_session_id', 'Malformed session id');
    const [id, action, extra] = tail.split('/');
    if (!id || extra !== undefined || (action !== undefined && action !== 'complete' && action !== 'cancel')) {
      return acpError(404, 'invalid_request', 'unknown_endpoint', `Unknown checkout session endpoint '${tail}'`);
    }
    const endpoint = action ?? 'update';
    const ctx = await preparePost(req, endpoint, resolveAuth, id);
    if (ctx instanceof Response) return ctx;
    if (ctx.replay) return ctx.replay;
    const idemStoreKey = ctx.lease;
    // A single checkout can receive concurrent DELETE-like cancels, edits
    // and completions with unrelated request keys. Serialize by session.
    const mutationKey = `acp:mutation:${id}`;
    let lease: CheckoutLease | undefined;
    try {
    const initial = await surface.load(id);
    if (initial?.principalId !== ctx.principal.id) return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
    lease = await CheckoutLease.acquire(store, mutationKey, { active: true });
    if (!lease) return acpError(409, 'invalid_request', 'payment_in_progress', 'Another operation on this checkout is in progress');
    const record = await surface.load(id);
    if (!record || record.principalId !== ctx.principal.id) {
      return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
    }
    const mutation = lease;
    let previous = structuredClone(record);
    const check = async () => {
      await idemStoreKey.check();
      await mutation.check();
    };
    const save = async () => {
      await check();
      await surface.save(record, previous);
      previous = JSON.parse(JSON.stringify(record)) as AcpSessionRecord;
    };
    const session = record.session;
    const body = ctx.body;

    // Expiry is real: an expired session accepts no update, complete or cancel.
    const expiresAt = session.expires_at ? Date.parse(session.expires_at) : undefined;
    if (expiresAt !== undefined && now() >= expiresAt && !['completed','canceled','complete_in_progress'].includes(session.status)) {
      session.status = 'expired';
      await save();
      await finishIdempotent(idemStoreKey, hashBody(body), 409, acpErrorBody('session_expired', `Checkout session '${id}' expired`), {}, record.revision);
      return acpError(409, 'invalid_request', 'session_expired', `Checkout session '${id}' expired`);
    }

    if (action === 'cancel') {
      if (session.status === 'completed') {
        // Cancelling a completed checkout reverses nothing.
        return acpError(409, 'invalid_request', 'session_completed', 'The checkout already completed; a refund is a separate operation');
      }
      if (session.status === 'complete_in_progress') {
        // A payment is in flight or unresolved: cancelling now would strand it.
        return acpError(409, 'invalid_request', 'payment_in_progress', 'A payment for this checkout is in progress or awaiting reconciliation; wait for it to finish before cancelling');
      }
      if (session.status !== 'canceled') {
        session.status = 'canceled';
        session.updated_at = iso(now());
        await save();
      }
      const responseBody = sessionResponse(record);
      await finishIdempotent(idemStoreKey, hashBody(body), 200, responseBody, {}, record.revision);
      return json(responseBody, 200);
    }

    if (action === undefined) {
      // Update: new items mean new terms; an earlier approval no longer applies.
      if (session.status === 'completed' || session.status === 'canceled') {
        return acpError(409, 'invalid_request', 'session_closed', `The checkout is ${session.status} and cannot be updated`);
      }
      if (session.status === 'complete_in_progress') {
        // Never move the terms under an in-flight or unresolved payment.
        return acpError(409, 'invalid_request', 'payment_in_progress', 'A payment for this checkout is in progress or awaiting reconciliation; update after it finishes');
      }
      const rawItems = body.line_items === undefined ? session.line_items.map(({ id, quantity }) => ({ id, quantity })) : body.line_items;
      try {
        const selected = body.selected_fulfillment_options === undefined ? session.selected_fulfillment_options : body.selected_fulfillment_options;
        const { lineItems, totals } = await surface['price'](rawItems as AcpItem[], session.fulfillment_options, selected);
        const changed = stableStringify(totals) !== stableStringify(session.totals) || stableStringify(lineItems) !== stableStringify(session.line_items) ||
          stableStringify(selected ?? []) !== stableStringify(session.selected_fulfillment_options ?? []);
        session.line_items = lineItems;
        session.totals = totals;
        if (body.buyer !== undefined) session.buyer = body.buyer as Record<string, unknown>;
        if (body.fulfillment_details !== undefined) session.fulfillment_details = body.fulfillment_details as Record<string, unknown>;
        if (Array.isArray(body.selected_fulfillment_options)) session.selected_fulfillment_options = body.selected_fulfillment_options;
        if (changed) {
          record.revision += 1;
          delete record.paymentAttempt;
          record.order = undefined;
        session.links = [];
          session.messages = [{ type: 'warning', code: 'price_change', content_type: 'plain', content: 'The total changed: a previous approval or payment attempt no longer applies to these terms.' }];
        }
        session.status = surface['initialStatus'](record);
        session.updated_at = iso(now());
        record.checkoutJwt = await surface['signTerms'](record);
        await save();
        const responseBody = sessionResponse(record);
        await finishIdempotent(idemStoreKey, hashBody(body), 200, responseBody, {}, record.revision);
        return json(responseBody, 200);
      } catch (error) {
        return checkoutFailure(error, id);
      }
    }

    // ── complete ──
    if (session.status === 'completed') {
      const responseBody = { ...sessionResponse(record), order: record.order };
      await finishIdempotent(idemStoreKey, hashBody(body), 200, responseBody, {}, record.revision);
      return json(responseBody, 200);
    }
    if (session.status === 'canceled') return acpError(409, 'invalid_request', 'session_canceled', 'The checkout was canceled');


    const paymentData = body.payment_data;
    const credential = object(paymentData) && object(paymentData.instrument) ? paymentData.instrument.credential : undefined;
    const token = object(paymentData) && 'instrument' in paymentData
      ? (object(credential) ? credential.token : undefined) : object(paymentData) && paymentData.token;
    if (!object(paymentData) || typeof paymentData.handler_id !== 'string' || !paymentData.handler_id ||
        typeof token !== 'string' || !token.trim() || ('token' in paymentData && token !== paymentData.token)) {
      return acpError(400, 'invalid_request', 'missing_payment_data', 'payment_data with handler_id and token is required', '$.payment_data');
    }
    const handler = merchant.handlers().find((entry) => entry.id === paymentData.handler_id);
    if (!handler) return acpError(400, 'invalid_request', 'unsupported_handler', `No payment handler '${paymentData.handler_id}'`);
    const method = options.method ? options.method(handler) : handler.id;
    if (typeof method !== 'string' || !method.trim()) return acpError(400, 'invalid_request', 'unsupported_handler', 'The payment handler is not mapped');
    const recovering = session.status === 'complete_in_progress';
    if (object(body.buyer)) {
      if (recovering && stableStringify(body.buyer) !== stableStringify(session.buyer ?? null)) {
        return acpError(400, 'invalid_request', 'invalid_buyer', 'The buyer cannot change during payment recovery');
      }
      session.buyer = body.buyer;
    }

    // AP2: a configured requirement is never bypassed by an ordinary request.
    const mandatesRaw = body.mandates as Record<string, unknown> | undefined;
    const hasMandates = !!mandatesRaw && typeof mandatesRaw.checkout === 'string' && typeof mandatesRaw.payment === 'string';
    if ((engine.requiresAp2 || options.requireAp2) && !hasMandates) {
      return acpError(400, 'invalid_request', 'ap2_mandate_required', 'This merchant requires AP2 Checkout and Payment Mandates; payment_data alone does not authorize the payment', '$.mandates');
    }
    let mandates: PayInput['mandates'];
    if (hasMandates) {
      const signedCheckout = record.checkoutJwt;
      if (!signedCheckout) return acpError(500, 'processing_error', 'checkout_not_signed', 'The merchant has no signed checkout to bind mandates to');
      if (mandatesRaw!.checkout_jwt !== undefined && mandatesRaw!.checkout_jwt !== signedCheckout) {
        return acpError(400, 'invalid_request', 'checkout_mismatch', 'The mandates are bound to a different checkout than this session');
      }
      mandates = {
        checkout: mandatesRaw!.checkout as string,
        payment: mandatesRaw!.payment as string,
        checkoutJwt: signedCheckout,
        openCheckout: Array.isArray(mandatesRaw!.open_checkout) ? mandatesRaw!.open_checkout as string[] : undefined,
        openPayment: Array.isArray(mandatesRaw!.open_payment) ? mandatesRaw!.open_payment as string[] : undefined,
      };
    }

    const total = money(surface['totalOf'](session), format());
    // Side-effect-free validation first: a bad token is refused before any
    // consent, budget or policy work - and long before anything is redeemed.
    if (!record.redemption && merchant.validateToken) {
      try {
        await merchant.validateToken({ handlerId: handler.id, token, principalId: ctx.principal.id, amount: total, session: structuredClone(session) });
      } catch (error) {
        return acpError(400, 'invalid_request', 'invalid_payment_token', 'The payment token is invalid for this checkout');
      }
    }

    const before = session.status;
    const attempt = record.paymentAttempt ?? 0;
    const input: PayInput = {
      principal: ctx.principal as PayInput['principal'],
      action: 'checkout:complete',
      merchant: merchant.name,
      items: session.line_items.map((line) => ({ id: line.id, quantity: line.quantity, unit: money(line.unit_amount, format()) })),
      total,
      // Request keys can change across clients. Only a price revision or a
      // journal-confirmed failure can create another provider operation.
      idempotencyKey: `acp:${id}:r${record.revision}${attempt ? ':a' + attempt : ''}`,
      tool: 'acp__checkout_complete',
      method,
      description: `ACP checkout ${id} revision ${record.revision}`,
      mandates,
    };
    const restore = async (status: AcpStatus) => {
      const state = await engine.attemptState(input).catch(() => 'in-progress');
      if (state === 'in-progress') return;
      if (state === 'failed') record.paymentAttempt = attempt + 1;
      session.status = status;
      session.updated_at = iso(now());
    };
    if (recovering && expiresAt !== undefined && now() >= expiresAt &&
        await engine.attemptState(input) !== 'in-progress') {
      session.status = 'expired';
      await save();
      return acpError(409, 'invalid_request', 'session_expired', 'The checkout expired before payment');
    }
    session.status = 'complete_in_progress';
    session.updated_at = iso(now());
    await save();

    let outcome: PaymentOutcome;
    try {
      await check();
      outcome = await engine.pay(input);
    } catch (error) {
      if (error instanceof CheckoutLeaseLost) throw error;
      report('payment', error, id, input.idempotencyKey, token);
      await restore(recovering ? 'ready_for_payment' : before);
      if (session.status !== 'complete_in_progress') await save();
      return acpError(502, 'processing_error', 'payment_engine_error', 'The payment could not be processed');
    }
    await check();

    if (outcome.result === 'needs-approval') {
      session.status = 'pending_approval';
      session.links = [];
      session.messages = [{ type: 'error', code: 'approval_required', resolution: 'requires_buyer_review', content_type: 'plain', content: `A human must approve this payment at ${outcome.approvalUrl} - then retry complete with the same Idempotency-Key.` }];
      session.updated_at = iso(now());
      await save();
      return json(sessionResponse(record), 202, { Location: outcome.approvalUrl });
    }

    if (outcome.result === 'needs-reconcile') {
      session.status = 'complete_in_progress';
      session.messages = [{ type: 'error', code: 'intervention_required', content_type: 'plain', content: `The payment outcome is unknown (operation ${outcome.operationId}). It will be reconciled before any new payment; do not pay again.` }];
      session.updated_at = iso(now());
      await save();
      return json(sessionResponse(record), 409);
    }

    if (outcome.result === 'declined') {
      await restore('ready_for_payment');
      session.messages = [{ type: 'error', code: 'payment_declined', content_type: 'plain', content: outcome.note }];
      session.updated_at = iso(now());
      await save();
      return acpError(outcome.note.startsWith('AP2:') ? 400 : 402, 'invalid_request', outcome.note.startsWith('AP2:') ? 'ap2_mandate_rejected' : 'payment_declined', outcome.note);
    }

    if (outcome.result === 'failed') {
      await restore('ready_for_payment');
      session.messages = [{ type: 'error', code: 'invalid', content_type: 'plain', content: outcome.note }];
      session.updated_at = iso(now());
      await save();
      return acpError(502, 'processing_error', 'payment_failed', outcome.note);
    }
    if (outcome.receipt.status === 'refunded') {
      session.status = 'canceled';
      session.updated_at = iso(now());
      session.messages = [{ type: 'error', code: 'payment_declined', content_type: 'plain', content: 'The payment was refunded. No order was created.' }];
      await save();
      return acpError(409, 'invalid_request', 'payment_refunded', 'The payment was refunded. No order was created.');
    }

    // paid or already-paid: exactly one order for this session. Only now, with
    // the payment authorized, is the single-use token redeemed - a decline, a
    // pending approval or a budget refusal never burns the buyer's credential.
    if (!record.redemption) {
      try {
        record.redemption = await merchant.redeemToken({ handlerId: handler.id, token, principalId: ctx.principal.id, amount: total, session: structuredClone(session) });
        if (!record.redemption?.reference) {
          delete record.redemption;
          throw new Error('Missing redemption reference');
        }
        await save();
      } catch (error) {
        if (error instanceof CheckoutLeaseLost) throw error;
        report('redemption', error, id, outcome.receipt.operationId, token);
        session.messages = [{ type: 'error', code: 'intervention_required', content_type: 'plain', content: `Payment succeeded (${outcome.receipt.operationId}) but the payment token could not be redeemed. Retry complete to recover.` }];
        session.updated_at = iso(now());
        await save();
        return acpError(500, 'processing_error', 'redemption_failed', 'The payment token could not be redeemed');
      }
    }
    if (!record.order) {
      try {
        await check();
        record.order = await merchant.createOrder({ session: structuredClone(session), payment: { reference: record.redemption.reference, operationId: outcome.receipt.operationId } });
        if (!record.order?.id) {
          delete record.order;
          throw new Error('Missing order reference');
        }
      } catch (error) {
        if (error instanceof CheckoutLeaseLost) throw error;
        report('order', error, id, outcome.receipt.operationId, token);
        session.messages = [{ type: 'error', code: 'intervention_required', content_type: 'plain', content: `Payment succeeded (${outcome.receipt.operationId}) but the order could not be created. Recover with the same Idempotency-Key.` }];
        session.updated_at = iso(now());
        await save();
        return acpError(500, 'processing_error', 'order_failed', 'The order could not be created');
      }
    }
    session.status = 'completed';
    session.messages = [];
    session.links = [];
    session.updated_at = iso(now());
    await save();
    const responseBody = { ...sessionResponse(record), order: record.order };
    await finishIdempotent(idemStoreKey, hashBody(body), 200, responseBody, {}, record.revision);
    gateway.emit({ type: 'tool_call', tool: 'acp__checkout_complete', agent: ctx.principal.name, ok: true });
    return json(responseBody, 200);
    } catch (error) {
      if (error instanceof CheckoutLeaseLost) return busy();
      if (error instanceof InvalidCheckout) return checkoutFailure(error, id);
      throw error;
    } finally {
      await lease?.release();
      await idemStoreKey.release();
    }
  });

  return surface;
}

function acpErrorBody(code: string, message: string): AcpErrorBody {
  return { type: 'invalid_request', code, message };
}

// ── deterministic sandbox merchant ──────────────────────────────────

export interface SandboxAcpOptions {
  name?: string;
  currency?: string;
  catalog: Record<string, { name: string; price: Money }>;
  /** Deterministic token secret; tests may pin it. Tokens are never logged. */
  tokenSecret?: string;
  signCheckout?: (terms: AcpCheckoutTerms) => Promise<string> | string;
  shipping?: Money;
}

/**
 * A local merchant: fixed catalog, one sandbox tokenized handler, in-memory
 * orders. Tokens are synthetic and scoped to one principal; nothing here
 * touches a real payment network.
 */
export function sandboxAcpMerchant(options: SandboxAcpOptions) {
  const currency = options.currency ?? 'USD';
  const format = moneyFormat(currency, minorDigits(currency));
  const checkPrice = (price: Money) => {
    assertMoney(price, { allowZero: true });
    if (price.format.code !== format.code || price.format.decimals !== format.decimals || price.format.network !== undefined) {
      throw new Error('Sandbox checkout needs one currency at its ISO 4217 precision');
    }
  };
  for (const entry of Object.values(options.catalog)) checkPrice(entry.price);
  if (options.shipping) checkPrice(options.shipping);
  const tokens = new Map<string, { principalId: string; sessionId?: string }>();
  const orders = new Map<string, AcpOrder>();
  let orderCounter = 0;
  let tokenCounter = 0;
  const secret = sandboxTestSecret(options.tokenSecret, 'sandbox-acp-token-secret', 'sandboxAcpMerchant');

  const merchant: AcpMerchantHost & { issueToken(principalId: string, sessionId?: string): string } = {
    name: options.name ?? 'AgentGate Sandbox Merchant',
    currency,
    lineItems(items) {
      return items.map((item) => {
        const entry = options.catalog[item.id];
        if (!entry || !Object.hasOwn(options.catalog, item.id)) throw new Error('Unknown item');
        checkPrice(entry.price);
        return { id: item.id, name: entry.name, quantity: item.quantity, unit_amount: entry.price.minor };
      });
    },
    totals(lineItems) {
      const subtotal = lineItems.reduce((sum, line) => sum + line.unit_amount * line.quantity, 0);
      if (options.shipping) checkPrice(options.shipping);
      const shipping = options.shipping?.minor ?? 0;
      return { currency, subtotal, tax: 0, shipping, discount: 0, total: subtotal + shipping };
    },
    handlers() {
      return [{
        id: 'sandbox_token',
        name: 'dev.agentgate.sandbox.token',
        version: '2026-04-17',
        spec: 'https://agentgate.dev/specs/sandbox-token',
        requires_delegate_payment: false,
        requires_pci_compliance: false,
        psp: 'agentgate-sandbox',
        config_schema: 'https://agentgate.dev/schemas/sandbox-config.json',
        instrument_schemas: ['https://agentgate.dev/schemas/sandbox-instrument.json'],
        config: { mode: 'test' },
      }];
    },
    fulfillmentOptions() {
      // Official FulfillmentOptionDigital shape: type, id, title and totals are required.
      return [{ type: 'digital', id: 'digital', title: 'Digital delivery', totals: [{ type: 'fulfillment', display_text: 'Digital delivery', amount: 0 }] }];
    },
    issueToken(principalId: string, sessionId?: string) {
      tokenCounter += 1;
      const token = `spt_sbx_${createTokenDigest(secret, `${principalId}:${tokenCounter}`)}`;
      tokens.set(token, { principalId, sessionId });
      return token;
    },
    validateToken({ token, principalId, handlerId, session }) {
      if (handlerId !== 'sandbox_token') throw new Error(`Unsupported handler '${handlerId}'`);
      const entry = tokens.get(token);
      // A token is scoped to the principal it was issued to. Check only - never burn it here.
      if (!entry || entry.principalId !== principalId || (entry.sessionId !== undefined && entry.sessionId !== session.id)) throw new Error('The payment token is invalid for this user');
    },
    async redeemToken({ token, principalId, amount, handlerId, session }) {
      if (handlerId !== 'sandbox_token') throw new Error(`Unsupported handler '${handlerId}'`);
      const entry = tokens.get(token);
      // A token is scoped to the principal it was issued to and is single-use.
      if (!entry || entry.principalId !== principalId || (entry.sessionId !== undefined && entry.sessionId !== session.id)) throw new Error('The payment token is invalid for this user');
      tokens.delete(token);
      assertMoney(amount);
      return { reference: `tok_ref_${createTokenDigest(secret, token).slice(0, 24)}` };
    },
    ...(options.signCheckout ? { signCheckout: options.signCheckout } : {}),
    createOrder({ session, payment }) {
      orderCounter += 1;
      const order: AcpOrder = {
        id: `ord_${orderCounter}`,
        checkout_session_id: session.id,
        permalink_url: `https://sandbox.example/orders/ord_${orderCounter}`,
        order_number: String(1000 + orderCounter),
        status: 'confirmed',
        line_items: session.line_items.map((line) => ({ id: line.id, title: line.name ?? line.id, quantity: { ordered: line.quantity, current: line.quantity } })),
        totals: session.totals,
      };
      orders.set(order.id, order);
      void payment;
      return order;
    },
    getOrder(orderId) { return orders.get(orderId); },
  };
  return merchant;
}

function createTokenDigest(secret: string, value: string): string {
  // A digest, not a reversible encoding: the raw value never round-trips.
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  const input = `${secret}:${value}`;
  for (let i = 0; i < input.length; i += 1) {
    h1 = Math.imul(h1 ^ input.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + input.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}`.padStart(16, '0').slice(0, 24);
}

