// ── Payments: the gateway surface (P0) ──────────────────────────────
//
// Mounts the payment endpoints ONLY when a host configures payments.
// A free gateway registers nothing, initializes no provider and
// advertises nothing.
//
// Both entry points (HTTP and the MCP tool) call the SAME PaymentsEngine,
// so ToolPolicy, approvals, budget and the OperationJournal apply
// identically no matter which surface a client uses.
//
// Routes (under the gateway's basePath):
//   GET  /payments/quote?item=&quantity=   read a price (no write)
//   POST /payments/pay                    authorize + pay one action
//   GET  /payments/receipts/<opId>         the entitled principal's receipt
//   POST /payments/reconcile              resolve an unknown outcome
//
// Never trusts a browser-supplied principal, price or "paid" flag: the
// principal comes from requireAuth and the price from the host's
// PriceResolver.

import { json } from '../types.ts';
import type { AgentGateway } from '../gateway.ts';
import { requirePaymentScope, type PaymentAction } from './money.ts';
import { assertMoney, formatMoney, money } from './money.ts';
import type { PaymentReceipt } from './contracts.ts';
import type { PaymentsEngine } from './engine.ts';

export interface PaymentsSurfaceOptions {
  engine: PaymentsEngine;
  /** Price list the quote and pay endpoints read. Never a client price. */
  price: { price(itemId: string, quantity: number): Promise<import('./money.ts').Money> | import('./money.ts').Money; revision(): Promise<string> | string };
  /** Merchant name shown on receipts and bound into the terms. */
  merchant: string;
  /** Register an MCP tool that pays through the same engine. Default true. */
  mcpTool?: boolean | string;
}

const badRequest = (message: string) => json({ error: message }, 400);
/** Only messages explicitly intended for the customer cross this boundary. */
export class InvalidQuote extends Error {}
function quoteError(error: unknown) {
  if (error instanceof InvalidQuote) return badRequest(error.message);
  console.error('[agentgate] Price resolver failed', error);
  return json({ error: 'Unable to calculate the price' }, 500);
}
const forbidden = (message: string) => json({ error: message }, 403);
function visibleReceipt({ principalId: _owner, ...visible }: PaymentReceipt) {
  return visible;
}

/** Map an action to a scope check against the authenticated principal. */
function checkPaymentScope(principal: { scopes: string[] }, action: PaymentAction): Response | undefined {
  try {
    requirePaymentScope(principal.scopes, action);
    return undefined;
  } catch (error) {
    return forbidden(error instanceof Error ? error.message : 'Payment access denied');
  }
}

export class PaymentsSurface {
  readonly engine: PaymentsEngine;
  readonly options: PaymentsSurfaceOptions;

  constructor(options: PaymentsSurfaceOptions) {
    this.engine = options.engine;
    this.options = options;
  }

  async quote(itemId: string, quantity: number): Promise<{ unit: import('./money.ts').Money; total: import('./money.ts').Money; revision: string }> {
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) throw new InvalidQuote('quantity must be an integer 1-1000');
    const unit = assertMoney(await this.options.price.price(itemId, 1), { allowZero: true });
    const total = assertMoney(await this.options.price.price(itemId, quantity), { allowZero: true });
    // The total must equal unit x quantity exactly - a host that rounds is a bug.
    if (total.minor !== unit.minor * quantity || total.format.code !== unit.format.code ||
        total.format.decimals !== unit.format.decimals || total.format.network !== unit.format.network) {
      throw new InvalidQuote('price resolver returned a total that is not unit x quantity (no rounding allowed)');
    }
    return { unit, total, revision: String(await this.options.price.revision()) };
  }
}

export function mountPayments(gateway: AgentGateway, options: PaymentsSurfaceOptions): PaymentsSurface {
  const surface = new PaymentsSurface(options);

  gateway.authRoute('GET', gateway.path('/payments/quote'), async (req, resolveAuth) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const denied = checkPaymentScope(auth.principal, 'quote');
    if (denied) return denied;
    const url = new URL(req.url);
    const item = url.searchParams.get('item');
    const quantity = Number(url.searchParams.get('quantity') ?? '1');
    if (!item) return badRequest('item is required');
    try {
      const quote = await surface.quote(item, quantity);
      // A quote creates nothing: no order, no reservation, no operation.
      return json({ item, quantity, unit: quote.unit, total: quote.total, revision: quote.revision, action: 'preview' });
    } catch (error) {
      return quoteError(error);
    }
  });

  gateway.authRoute('POST', gateway.path('/payments/pay'), async (req, resolveAuth) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const denied = checkPaymentScope(auth.principal, 'pay');
    if (denied) return denied;
    let body: { item?: string; quantity?: number; idempotencyKey?: string; method?: string };
    try {
      body = await req.json();
    } catch {
      return badRequest('Expected a JSON body');
    }
    if (typeof body?.item !== 'string' || !body.item.trim() ||
        typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim() || [...body.idempotencyKey].length > 255) return badRequest('item and idempotencyKey are required');
    if (body.method !== undefined && (typeof body.method !== 'string' || !body.method.trim())) return badRequest('Invalid payment method');
    const quantity = body.quantity ?? 1;
    let quote;
    try {
      quote = await surface.quote(body.item, quantity);
      if (!quote.total.minor) throw new InvalidQuote('Payment requires a positive total');
    } catch (error) {
      return quoteError(error);
    }
    if (body.method !== undefined) {
      try { surface.engine.method(body.method); }
      catch { return badRequest('Invalid payment method'); }
    }
    const outcome = await surface.engine.pay({
      principal: auth.principal,
      action: 'checkout:pay',
      merchant: surface.options.merchant,
      items: [{ id: body.item, quantity, unit: quote.unit }],
      total: quote.total,
      idempotencyKey: body.idempotencyKey,
      tool: 'payments__pay',
      description: `${quantity} x ${body.item}`,
      method: body.method,
    });
    const status = outcome.result === 'paid' || outcome.result === 'already-paid' ? 200
      : outcome.result === 'needs-approval' ? 202
      : outcome.result === 'needs-reconcile' ? 409
      : outcome.result === 'declined' ? 403
      : 502;
    gateway.emit({ type: 'tool_call', tool: 'payments__pay', agent: auth.principal.name, ok: outcome.result === 'paid' || outcome.result === 'already-paid' });
    return json('receipt' in outcome ? { ...outcome, receipt: visibleReceipt(outcome.receipt) } : outcome, status);
  });

  gateway.authRoute('GET', gateway.path('/payments/receipts/*'), async (req, resolveAuth) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const denied = checkPaymentScope(auth.principal, 'read');
    if (denied) return denied;
    const prefix = gateway.path('/payments/receipts/');
    const pathname = new URL(req.url).pathname;
    let operationId: string;
    try {
      operationId = decodeURIComponent(pathname.slice(pathname.indexOf(prefix) + prefix.length).replace(/^\/+/, ''));
    } catch {
      return badRequest('Invalid operationId');
    }
    if (!operationId) return badRequest('operationId is required');
    // Entitlement is proven, never assumed: the journal record's owner, or
    // the receipt's own owner when the journal is unavailable or expired.
    // Without one of them the receipt is not served.
    const record = await surface.engine['journal'].get(operationId).catch(() => undefined);
    const receipt = await surface.engine.receipt(operationId);
    const owner = record?.principalId ?? receipt?.principalId;
    if (!owner || owner !== auth.principal.id) return forbidden('This receipt belongs to another user');
    if (!receipt) return json({ error: 'No receipt for that operation' }, 404);
    return json(visibleReceipt(receipt));
  });

  gateway.authRoute('POST', gateway.path('/payments/reconcile'), async (req, resolveAuth) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const denied = checkPaymentScope(auth.principal, 'read');
    if (denied) return denied;
    let body: { operationId?: string };
    try {
      body = await req.json();
    } catch {
      return badRequest('Expected a JSON body');
    }
    if (typeof body?.operationId !== 'string' || !body.operationId.trim()) return badRequest('operationId is required');
    // Reconciliation needs the operation itself: an id with no record is not
    // reconciled on a stranger's say-so.
    const record = await surface.engine['journal'].get(body.operationId);
    if (!record) return json({ error: 'Unknown operation' }, 404);
    if (record.principalId !== auth.principal.id) return forbidden('This operation belongs to another user');
    const outcome = await surface.engine.reconcile(body.operationId);
    return json(outcome.receipt ? { ...outcome, receipt: visibleReceipt(outcome.receipt) } : outcome, outcome.result === 'still-unknown' ? 202 : 200);
  });

  if (options.mcpTool !== false) {
    const name = typeof options.mcpTool === 'string' ? options.mcpTool : 'payments__pay';
    gateway.use({
      name: 'payments-surface',
      setup(api) {
        api.tool({
          name,
          description: 'Pay for one item through the gateway payment engine (same policy, approval, budget and journal as the HTTP endpoint).',
          scopes: ['payments:pay'],
          inputSchema: {
            type: 'object',
            properties: {
              item: { type: 'string' },
              quantity: { type: 'number' },
              idempotencyKey: { type: 'string', maxLength: 255 },
            },
            required: ['item', 'idempotencyKey'],
          },
          async handler(args: { item: string; quantity?: number; idempotencyKey: string }, ctx) {
            const principal = ctx?.principal;
            if (!principal) return { content: [{ type: 'text', text: 'Authentication is required to pay.' }], isError: true };
            try {
              requirePaymentScope(principal.scopes, 'pay');
            } catch (error) {
              return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
            }
            const quantity = args.quantity ?? 1;
            const quote = await surface.quote(args.item, quantity);
            const outcome = await surface.engine.pay({
              principal,
              action: 'checkout:pay',
              merchant: surface.options.merchant,
              items: [{ id: args.item, quantity, unit: quote.unit }],
              total: quote.total,
              idempotencyKey: args.idempotencyKey,
              tool: name,
            });
            if (outcome.result === 'paid' || outcome.result === 'already-paid') {
              return {
                content: [{ type: 'text', text: `${outcome.result === 'paid' ? 'Paid' : 'Already paid'}: ${formatMoney(outcome.receipt.total)} to ${outcome.receipt.payee}. Receipt ${outcome.receipt.supportReference}.` }],
                _meta: { 'org.paymentauth/receipt': visibleReceipt(outcome.receipt) },
              };
            }
            if (outcome.result === 'needs-approval') {
              return { content: [{ type: 'text', text: `Approval required: ${outcome.approvalUrl} (then retry with the same idempotencyKey). Fingerprint ${outcome.fingerprint.slice(0, 16)}.` }], isError: true };
            }
            if (outcome.result === 'needs-reconcile') {
              return { content: [{ type: 'text', text: `Outcome unknown for ${outcome.operationId}: reconcile before paying again.` }], isError: true };
            }
            if (outcome.result === 'declined') {
              return { content: [{ type: 'text', text: `Not paid: ${outcome.note}` }], isError: true };
            }
            return { content: [{ type: 'text', text: `Payment failed: ${outcome.note}` }], isError: true };
          },
        });
      },
    });
  }

  return surface;
}

/** A price resolver over a fixed catalog - the shape a merchant host supplies. */
export function catalogPrice(entries: Record<string, import('./money.ts').Money>, revision = '1'): { price: (itemId: string, quantity: number) => import('./money.ts').Money; revision: () => string } {
  return {
    price(itemId: string, quantity: number) {
      const unit = entries[itemId];
      if (!Object.hasOwn(entries, itemId) || !unit) throw new InvalidQuote(`Unknown item '${itemId}'`);
      return money(unit.minor * quantity, unit.format);
    },
    revision: () => revision,
  };
}
