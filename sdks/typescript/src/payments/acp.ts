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
import { completeCheckout } from './acp-completion.ts';
import { checkoutFormat, initialStatus, InvalidCheckout, priceCheckout, signTerms } from './acp-pricing.ts';
import { stableStringify } from '../approval.ts';
import {
  acpError,
  busy,
  preparePost,
  report,
  requireScope,
  sessionResponse,
  versionCheck,
  type CheckoutServices,
  type CheckoutPost,
  type Mutation,
} from './acp-request.ts';
import { randomUUID } from 'node:crypto';
import type { AgentGateway } from '../gateway.ts';
import type { StateStore } from '../state.ts';
import { assertMoney, moneyFormat, type Money } from './money.ts';
import { minorDigits } from './iso4217.ts';
import { CheckoutLease, CheckoutLeaseLost } from './acp-lease.ts';
import { sandboxTestSecret } from './sandbox.ts';
import type { PaymentsEngine } from './engine.ts';

export const ACP_SNAPSHOT = '2026-04-17';
export { ACP_SUPPORTED_VERSIONS } from './acp-request.ts';

// ── wire types ───────────────────────────────────────────────────────

export interface AcpItem {
  id: string;
  quantity: number;
}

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
  type:
    | 'items_base_amount'
    | 'items_discount'
    | 'subtotal'
    | 'discount'
    | 'fulfillment'
    | 'tax'
    | 'fee'
    | 'gift_wrap'
    | 'tip'
    | 'store_credit'
    | 'total'
    | 'amount_refunded';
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
  | 'incomplete'
  | 'not_ready_for_payment'
  | 'requires_escalation'
  | 'authentication_required'
  | 'ready_for_payment'
  | 'pending_approval'
  | 'complete_in_progress'
  | 'completed'
  | 'canceled'
  | 'in_progress'
  | 'expired';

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
  line_items: {
    id: string;
    title: string;
    quantity: { ordered: number; current: number; fulfilled?: number };
  }[];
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
export interface AcpFulfillmentSelection {
  optionId: string;
  type: string;
  itemIds: string[];
}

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
  validateToken?(input: {
    handlerId: string;
    token: string;
    principalId: string;
    amount: Money;
    session: AcpSession;
  }): Promise<void> | void;
  /**
   * Redeem a tokenized handler credential. The raw token must never be
   * stored or returned: only a safe reference leaves this call.
   */
  redeemToken(input: {
    handlerId: string;
    token: string;
    principalId: string;
    amount: Money;
    session: AcpSession;
  }): Promise<{ reference: string }>;
  /** Sign the checkout terms as the merchant (for AP2 mandate binding). */
  signCheckout?(terms: AcpCheckoutTerms): Promise<string> | string;
  createOrder(input: {
    session: AcpSession;
    payment: { reference: string; operationId: string };
  }): Promise<AcpOrder> | AcpOrder;
  getOrder?(orderId: string): Promise<AcpOrder | undefined> | AcpOrder | undefined;
}

// ── stored records ──────────────────────────────────────────────────

export interface AcpSessionRecord {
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

function checkoutFailure(error: unknown, id?: string): Response {
  if (error instanceof CheckoutLeaseLost)
    return acpError(409, 'invalid_request', 'payment_in_progress', 'A checkout request is still in progress');
  if (error instanceof InvalidCheckout)
    return acpError(400, 'invalid_request', 'invalid_checkout', error.message);
  report('prepare', error, id);
  return acpError(
    400,
    'invalid_request',
    'invalid_checkout',
    'The merchant could not price or sign the requested checkout',
  );
}

export class AcpSurface {
  readonly options: AcpSurfaceOptions;
  private readonly store: StateStore;

  constructor(options: AcpSurfaceOptions) {
    this.options = options;
    this.store = options.store;
    if (!this.store.add || !this.store.compareAndSet)
      throw new Error('ACP requires atomic add and compareAndSet');
    checkoutFormat(options.merchant);
    if (options.requireAp2 && !options.engine.requiresAp2) {
      throw new Error('requireAp2 needs an AP2 verifier on the engine - ACP never verifies mandates itself');
    }
  }

  private sessionKey(id: string): string {
    return `acp:session:${id}`;
  }

  async load(id: string): Promise<AcpSessionRecord | undefined> {
    return this.store.get<AcpSessionRecord>(this.sessionKey(id));
  }

  async save(record: AcpSessionRecord, expected?: AcpSessionRecord): Promise<void> {
    const key = this.sessionKey(record.session.id);
    const normal = this.options.sessionTtlSeconds ?? 86400;
    const ttl = record.session.status === 'complete_in_progress' ? Math.max(normal, 86400) : normal;
    const bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes) > 1_048_576)
      throw new InvalidCheckout('Checkout exceeds the session size limit');
    const value = JSON.parse(bytes) as AcpSessionRecord;
    if (!expected) return this.store.set(key, value, ttl);
    if (!(await this.store.compareAndSet!(key, expected, value, ttl))) throw new CheckoutLeaseLost();
  }
}

// ── mounting on the gateway ────────────────────────────────────────

function timestamp(ms: number) {
  return new Date(ms).toISOString();
}

async function createSession(
  surface: AcpSurface,
  services: CheckoutServices,
  req: Request,
  ctx: CheckoutPost,
) {
  const { merchant, now, options } = services;
  const { body } = ctx;
  const rawItems = body.line_items;
  if (!Array.isArray(rawItems))
    return acpError(400, 'invalid_request', 'missing_line_items', 'line_items is required', '$.line_items');
  const offered = merchant.fulfillmentOptions?.() ?? [];
  const { lineItems, totals } = await priceCheckout(
    merchant,
    rawItems,
    offered,
    body.selected_fulfillment_options,
  );
  const ts = now();
  const id = `cs_${randomUUID()}`;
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
    created_at: timestamp(ts),
    updated_at: timestamp(ts),
    expires_at: timestamp(ts + (options.sessionTtlSeconds ?? 24 * 3600) * 1000),
    metadata: (body.metadata as Record<string, string>) ?? undefined,
  };
  const record: AcpSessionRecord = { session, principalId: ctx.principal.id, revision: 1, createdAt: ts };
  session.status = initialStatus(merchant, session);
  record.checkoutJwt = await signTerms(merchant, session, record.revision);
  await ctx.lease.check();
  await surface.save(record);
  const responseBody = sessionResponse(record);
  const requestId = req.headers.get('request-id');
  const headers = { 'Idempotency-Key': ctx.idem };
  await ctx.finish(201, responseBody, { ...headers, 'Request-Id': requestId ?? '' });
  return json(responseBody, 201, requestId ? { ...headers, 'Request-Id': requestId } : headers);
}

async function cancelSession({ ctx, record, save }: Mutation, now: () => number) {
  const { session } = record;
  if (session.status === 'completed') {
    // Cancelling a completed checkout reverses nothing.
    return acpError(
      409,
      'invalid_request',
      'session_completed',
      'The checkout already completed; a refund is a separate operation',
    );
  }
  if (session.status === 'complete_in_progress') {
    // A payment is in flight or unresolved: cancelling now would strand it.
    return acpError(
      409,
      'invalid_request',
      'payment_in_progress',
      'A payment for this checkout is in progress or awaiting reconciliation; wait for it to finish before cancelling',
    );
  }
  if (session.status !== 'canceled') {
    session.status = 'canceled';
    session.updated_at = timestamp(now());
    await save();
  }
  const responseBody = sessionResponse(record);
  await ctx.finish(200, responseBody, {}, record.revision);
  return json(responseBody, 200);
}

async function updateSession({ merchant, now }: CheckoutServices, { ctx, id, record, save }: Mutation) {
  const { body } = ctx;
  const { session } = record;
  // Update: new items mean new terms; an earlier approval no longer applies.
  if (session.status === 'completed' || session.status === 'canceled') {
    return acpError(
      409,
      'invalid_request',
      'session_closed',
      `The checkout is ${session.status} and cannot be updated`,
    );
  }
  if (session.status === 'complete_in_progress') {
    // Never move the terms under an in-flight or unresolved payment.
    return acpError(
      409,
      'invalid_request',
      'payment_in_progress',
      'A payment for this checkout is in progress or awaiting reconciliation; update after it finishes',
    );
  }
  const rawItems =
    body.line_items === undefined
      ? session.line_items.map(({ id, quantity }) => ({ id, quantity }))
      : body.line_items;
  try {
    const selected =
      body.selected_fulfillment_options === undefined
        ? session.selected_fulfillment_options
        : body.selected_fulfillment_options;
    const { lineItems, totals } = await priceCheckout(
      merchant,
      rawItems,
      session.fulfillment_options,
      selected,
    );
    const changed =
      stableStringify(totals) !== stableStringify(session.totals) ||
      stableStringify(lineItems) !== stableStringify(session.line_items) ||
      stableStringify(selected ?? []) !== stableStringify(session.selected_fulfillment_options ?? []);
    session.line_items = lineItems;
    session.totals = totals;
    if (body.buyer !== undefined) session.buyer = body.buyer as Record<string, unknown>;
    if (body.fulfillment_details !== undefined)
      session.fulfillment_details = body.fulfillment_details as Record<string, unknown>;
    if (Array.isArray(body.selected_fulfillment_options))
      session.selected_fulfillment_options = body.selected_fulfillment_options;
    if (changed) {
      record.revision += 1;
      delete record.paymentAttempt;
      record.order = undefined;
      session.links = [];
      session.messages = [
        {
          type: 'warning',
          code: 'price_change',
          content_type: 'plain',
          content:
            'The total changed: a previous approval or payment attempt no longer applies to these terms.',
        },
      ];
    }
    session.status = initialStatus(merchant, session);
    session.updated_at = timestamp(now());
    record.checkoutJwt = await signTerms(merchant, session, record.revision);
    await save();
    const responseBody = sessionResponse(record);
    await ctx.finish(200, responseBody, {}, record.revision);
    return json(responseBody, 200);
  } catch (error) {
    return checkoutFailure(error, id);
  }
}

export function mountAcp(gateway: AgentGateway, options: AcpSurfaceOptions): AcpSurface {
  const surface = new AcpSurface(options);
  const prefix = options.prefix ?? '/checkout_sessions';
  const store = options.store;
  // Use the same store for the lifetime of the session and both leases.
  const state = { surface, store };
  const merchant = options.merchant;
  const engine = options.engine;
  const now = () => options.now?.() ?? Date.now();
  const services = { merchant, engine, options, now };

  const sessionTail = (req: Request) => {
    const raw = new URL(req.url).pathname.slice(gateway.path(prefix).length).replace(/^\/+/, '');
    if (/%2f/i.test(raw)) return undefined;
    try {
      return decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  };
  // ── POST /checkout_sessions ──
  gateway.authRoute('POST', gateway.path(prefix), async (req, resolveAuth) => {
    const ctx = await preparePost(state, req, 'create', resolveAuth);
    if (ctx instanceof Response) return ctx;
    try {
      return await createSession(surface, services, req, ctx);
    } catch (error) {
      return checkoutFailure(error);
    } finally {
      await ctx.lease.release();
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
    if (!id || id.includes('/'))
      return acpError(
        400,
        'invalid_request',
        'invalid_session_id',
        'A single checkout session id is required',
      );
    const record = await surface.load(id);
    // Another principal's session does not exist for us.
    if (!record || record.principalId !== auth.principal.id)
      return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
    return json(sessionResponse(record), 200);
  });

  // ── POST /checkout_sessions/{id}[ /complete | /cancel ] ──
  gateway.authRoute('POST', gateway.path(`${prefix}/*`), async (req, resolveAuth) => {
    const tail = sessionTail(req);
    if (tail === undefined)
      return acpError(400, 'invalid_request', 'invalid_session_id', 'Malformed session id');
    const parts = tail.split('/');
    const id = parts[0];
    const action = parts.at(1);
    if (!id || parts.length > 2 || (action !== undefined && action !== 'complete' && action !== 'cancel')) {
      return acpError(
        404,
        'invalid_request',
        'unknown_endpoint',
        `Unknown checkout session endpoint '${tail}'`,
      );
    }
    const endpoint = action ?? 'update';
    const ctx = await preparePost(state, req, endpoint, resolveAuth, id);
    if (ctx instanceof Response) return ctx;
    const requestLease = ctx.lease;
    // Edits, cancellations and completions can use different request keys.
    // Hold a second lease on the session itself until the operation finishes.
    const mutationKey = `acp:mutation:${id}`;
    let lease: CheckoutLease | undefined;
    try {
      const initial = await surface.load(id);
      if (initial?.principalId !== ctx.principal.id)
        return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
      lease = await CheckoutLease.acquire(store, mutationKey, { active: true });
      if (!lease)
        return acpError(
          409,
          'invalid_request',
          'payment_in_progress',
          'Another operation on this checkout is in progress',
        );
      const record = await surface.load(id);
      if (!record || record.principalId !== ctx.principal.id) {
        return acpError(404, 'invalid_request', 'checkout_session_not_found', `No checkout session '${id}'`);
      }
      const mutation = lease;
      let previous = structuredClone(record);
      const check = async () => {
        await requestLease.check();
        await mutation.check();
      };
      const save = async () => {
        await check();
        await surface.save(record, previous);
        previous = JSON.parse(JSON.stringify(record)) as AcpSessionRecord;
      };
      const session = record.session;

      // A payment with an uncertain outcome must still be recoverable after expiry.
      const expiresAt = session.expires_at ? Date.parse(session.expires_at) : undefined;
      if (
        expiresAt !== undefined &&
        now() >= expiresAt &&
        !['completed', 'canceled', 'complete_in_progress'].includes(session.status)
      ) {
        session.status = 'expired';
        await save();
        await ctx.finish(
          409,
          acpErrorBody('session_expired', `Checkout session '${id}' expired`),
          {},
          record.revision,
        );
        return acpError(409, 'invalid_request', 'session_expired', `Checkout session '${id}' expired`);
      }

      const change = { id, record, ctx, check, save, expiresAt };
      // Await each branch so finally cannot release either lease during a write.
      switch (endpoint) {
        case 'cancel':
          return await cancelSession(change, now);
        case 'update':
          return await updateSession(services, change);
        case 'complete':
          return await completeCheckout(gateway, services, change);
      }
    } catch (error) {
      if (error instanceof CheckoutLeaseLost) return busy();
      if (error instanceof InvalidCheckout) return checkoutFailure(error, id);
      throw error;
    } finally {
      await lease?.release();
      await requestLease.release();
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
    if (
      price.format.code !== format.code ||
      price.format.decimals !== format.decimals ||
      price.format.network !== undefined
    ) {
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
      return [
        {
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
        },
      ];
    },
    fulfillmentOptions() {
      // Official FulfillmentOptionDigital shape: type, id, title and totals are required.
      return [
        {
          type: 'digital',
          id: 'digital',
          title: 'Digital delivery',
          totals: [{ type: 'fulfillment', display_text: 'Digital delivery', amount: 0 }],
        },
      ];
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
      if (
        !entry ||
        entry.principalId !== principalId ||
        (entry.sessionId !== undefined && entry.sessionId !== session.id)
      )
        throw new Error('The payment token is invalid for this user');
    },
    async redeemToken({ token, principalId, amount, handlerId, session }) {
      if (handlerId !== 'sandbox_token') throw new Error(`Unsupported handler '${handlerId}'`);
      const entry = tokens.get(token);
      // A token is scoped to the principal it was issued to and is single-use.
      if (
        !entry ||
        entry.principalId !== principalId ||
        (entry.sessionId !== undefined && entry.sessionId !== session.id)
      )
        throw new Error('The payment token is invalid for this user');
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
        line_items: session.line_items.map((line) => ({
          id: line.id,
          title: line.name ?? line.id,
          quantity: { ordered: line.quantity, current: line.quantity },
        })),
        totals: session.totals,
      };
      orders.set(order.id, order);
      void payment;
      return order;
    },
    getOrder(orderId) {
      return orders.get(orderId);
    },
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
