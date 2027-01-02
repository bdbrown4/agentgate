import { stableStringify } from '../approval.ts';
import type { AgentGateway } from '../gateway.ts';
import { isRecord, objectValue, type JsonObject } from '../json-object.ts';
import { json } from '../types.ts';
import { CheckoutLeaseLost } from './acp-lease.ts';
import { checkoutFormat, totalOf } from './acp-pricing.ts';
import { acpError, report, sessionResponse, type CheckoutServices, type Mutation } from './acp-request.ts';
import type { AcpStatus } from './acp.ts';
import type { PaymentReceipt } from './contracts.ts';
import type { PayInput, PaymentOutcome } from './engine.ts';
import { money } from './money.ts';

interface PreparedPayment {
  handlerId: string;
  token: string;
  input: PayInput;
}

function readCredential(value: unknown) {
  const payment = objectValue(value);
  const instrument = objectValue(payment?.instrument);
  const credential = objectValue(instrument?.credential);
  // Only old clients that omit the instrument may use a top-level token.
  const token = payment && 'instrument' in payment ? credential?.token : payment?.token;
  if (
    !payment ||
    typeof payment.handler_id !== 'string' ||
    !payment.handler_id ||
    typeof token !== 'string' ||
    !token.trim() ||
    ('token' in payment && token !== payment.token)
  ) {
    return acpError(
      400,
      'invalid_request',
      'missing_payment_data',
      'payment_data with handler_id and token is required',
      '$.payment_data',
    );
  }
  return { handlerId: payment.handler_id, token };
}

function readMandates(
  body: JsonObject,
  required: boolean,
  signedCheckout?: string,
): PayInput['mandates'] | Response {
  const mandates = objectValue(body.mandates);
  if (!mandates || typeof mandates.checkout !== 'string' || typeof mandates.payment !== 'string') {
    if (!required) return;
    return acpError(
      400,
      'invalid_request',
      'ap2_mandate_required',
      'This merchant requires AP2 Checkout and Payment Mandates; payment_data alone does not authorize the payment',
      '$.mandates',
    );
  }
  if (!signedCheckout)
    return acpError(
      500,
      'processing_error',
      'checkout_not_signed',
      'The merchant has no signed checkout to bind mandates to',
    );
  if (mandates.checkout_jwt !== undefined && mandates.checkout_jwt !== signedCheckout) {
    return acpError(
      400,
      'invalid_request',
      'checkout_mismatch',
      'The mandates are bound to a different checkout than this session',
    );
  }
  return {
    checkout: mandates.checkout,
    payment: mandates.payment,
    checkoutJwt: signedCheckout,
    openCheckout: Array.isArray(mandates.open_checkout) ? mandates.open_checkout : undefined,
    openPayment: Array.isArray(mandates.open_payment) ? mandates.open_payment : undefined,
  };
}

async function preparePayment(
  services: CheckoutServices,
  change: Mutation,
): Promise<PreparedPayment | Response> {
  const { merchant, engine, options } = services;
  const { ctx, record, id } = change;
  const { body } = ctx;
  const { session } = record;
  const credential = readCredential(body.payment_data);
  if (credential instanceof Response) return credential;
  const { handlerId, token } = credential;
  const handler = merchant.handlers().find((entry) => entry.id === handlerId);
  if (!handler)
    return acpError(400, 'invalid_request', 'unsupported_handler', `No payment handler '${handlerId}'`);
  const method = options.method ? options.method(handler) : handler.id;
  if (typeof method !== 'string' || !method.trim())
    return acpError(400, 'invalid_request', 'unsupported_handler', 'The payment handler is not mapped');
  const recovering = session.status === 'complete_in_progress';
  if (isRecord(body.buyer)) {
    if (recovering && stableStringify(body.buyer) !== stableStringify(session.buyer ?? null)) {
      return acpError(
        400,
        'invalid_request',
        'invalid_buyer',
        'The buyer cannot change during payment recovery',
      );
    }
    session.buyer = body.buyer;
  }

  const mandates = readMandates(body, engine.requiresAp2 || !!options.requireAp2, record.checkoutJwt);
  if (mandates instanceof Response) return mandates;
  const format = () => checkoutFormat(merchant);
  const total = money(totalOf(session), format());
  // Side-effect-free validation first: a bad token is refused before any
  // consent, budget or policy work - and long before anything is redeemed.
  if (!record.redemption && merchant.validateToken) {
    try {
      await merchant.validateToken({
        handlerId: handler.id,
        token,
        principalId: ctx.principal.id,
        amount: total,
        session: structuredClone(session),
      });
    } catch {
      return acpError(
        400,
        'invalid_request',
        'invalid_payment_token',
        'The payment token is invalid for this checkout',
      );
    }
  }

  const attempt = record.paymentAttempt ?? 0;
  const input: PayInput = {
    principal: ctx.principal,
    action: 'checkout:complete',
    merchant: merchant.name,
    items: session.line_items.map((line) => ({
      id: line.id,
      quantity: line.quantity,
      unit: money(line.unit_amount, format()),
    })),
    total,
    // Request keys can change across clients. Only a price revision or a
    // journal-confirmed failure can create another provider operation.
    idempotencyKey: `acp:${id}:r${record.revision}${attempt ? ':a' + attempt : ''}`,
    tool: 'acp__checkout_complete',
    method,
    description: `ACP checkout ${id} revision ${record.revision}`,
    mandates,
  };
  return { handlerId: handler.id, token, input };
}

async function payForCheckout(
  services: CheckoutServices,
  change: Mutation,
  prepared: PreparedPayment,
): Promise<PaymentReceipt | Response> {
  const { engine, now } = services;
  const { id, record, check, save, expiresAt } = change;
  const { input, token } = prepared;
  const { session } = record;
  const before = session.status;
  const recovering = before === 'complete_in_progress';
  const attempt = record.paymentAttempt ?? 0;
  const restore = async (status: AcpStatus) => {
    const state = await engine.attemptState(input).catch(() => 'in-progress');
    if (state === 'in-progress') return;
    if (state === 'failed') record.paymentAttempt = attempt + 1;
    session.status = status;
    session.updated_at = new Date(now()).toISOString();
  };
  if (
    recovering &&
    expiresAt !== undefined &&
    now() >= expiresAt &&
    (await engine.attemptState(input)) !== 'in-progress'
  ) {
    session.status = 'expired';
    await save();
    return acpError(409, 'invalid_request', 'session_expired', 'The checkout expired before payment');
  }
  session.status = 'complete_in_progress';
  session.updated_at = new Date(now()).toISOString();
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
    session.messages = [
      {
        type: 'error',
        code: 'approval_required',
        resolution: 'requires_buyer_review',
        content_type: 'plain',
        content: `A human must approve this payment at ${outcome.approvalUrl} - then retry complete with the same Idempotency-Key.`,
      },
    ];
    session.updated_at = new Date(now()).toISOString();
    await save();
    return json(sessionResponse(record), 202, { Location: outcome.approvalUrl });
  }

  if (outcome.result === 'needs-reconcile') {
    session.status = 'complete_in_progress';
    session.messages = [
      {
        type: 'error',
        code: 'intervention_required',
        content_type: 'plain',
        content: `The payment outcome is unknown (operation ${outcome.operationId}). It will be reconciled before any new payment; do not pay again.`,
      },
    ];
    session.updated_at = new Date(now()).toISOString();
    await save();
    return json(sessionResponse(record), 409);
  }

  if (outcome.result === 'declined') {
    await restore('ready_for_payment');
    session.messages = [
      { type: 'error', code: 'payment_declined', content_type: 'plain', content: outcome.note },
    ];
    session.updated_at = new Date(now()).toISOString();
    await save();
    return acpError(
      outcome.note.startsWith('AP2:') ? 400 : 402,
      'invalid_request',
      outcome.note.startsWith('AP2:') ? 'ap2_mandate_rejected' : 'payment_declined',
      outcome.note,
    );
  }

  if (outcome.result === 'failed') {
    await restore('ready_for_payment');
    session.messages = [{ type: 'error', code: 'invalid', content_type: 'plain', content: outcome.note }];
    session.updated_at = new Date(now()).toISOString();
    await save();
    return acpError(502, 'processing_error', 'payment_failed', outcome.note);
  }
  if (outcome.receipt.status === 'refunded') {
    session.status = 'canceled';
    session.updated_at = new Date(now()).toISOString();
    session.messages = [
      {
        type: 'error',
        code: 'payment_declined',
        content_type: 'plain',
        content: 'The payment was refunded. No order was created.',
      },
    ];
    await save();
    return acpError(
      409,
      'invalid_request',
      'payment_refunded',
      'The payment was refunded. No order was created.',
    );
  }

  // A partial capture is valid evidence, but cannot fulfill this basket.
  if (stableStringify(outcome.receipt.total) !== stableStringify(input.total)) {
    session.status = 'complete_in_progress';
    session.messages = [
      {
        type: 'error',
        code: 'intervention_required',
        content_type: 'plain',
        content:
          'The payment amount does not match the checkout total. Reconcile before fulfilling this order. Do not pay again.',
      },
    ];
    session.updated_at = new Date(now()).toISOString();
    await save();
    return json(sessionResponse(record), 409);
  }
  return outcome.receipt;
}

async function fulfillCheckout(
  services: CheckoutServices,
  change: Mutation,
  prepared: PreparedPayment,
  receipt: PaymentReceipt,
): Promise<Response> {
  const { merchant, now } = services;
  const { id, record, check, save, ctx } = change;
  const { handlerId, token, input } = prepared;
  const { session } = record;
  // paid or already-paid: exactly one order for this session. Only now, with
  // the payment authorized, is the single-use token redeemed - a decline, a
  // pending approval or a budget refusal never burns the buyer's credential.
  if (!record.redemption) {
    try {
      record.redemption = await merchant.redeemToken({
        handlerId,
        token,
        principalId: ctx.principal.id,
        amount: input.total,
        session: structuredClone(session),
      });
      if (!record.redemption?.reference) {
        delete record.redemption;
        throw new Error('Missing redemption reference');
      }
      await save();
    } catch (error) {
      if (error instanceof CheckoutLeaseLost) throw error;
      report('redemption', error, id, receipt.operationId, token);
      session.messages = [
        {
          type: 'error',
          code: 'intervention_required',
          content_type: 'plain',
          content: `Payment succeeded (${receipt.operationId}) but the payment token could not be redeemed. Retry complete to recover.`,
        },
      ];
      session.updated_at = new Date(now()).toISOString();
      await save();
      return acpError(
        500,
        'processing_error',
        'redemption_failed',
        'The payment token could not be redeemed',
      );
    }
  }
  if (!record.order) {
    try {
      await check();
      record.order = await merchant.createOrder({
        session: structuredClone(session),
        payment: { reference: record.redemption.reference, operationId: receipt.operationId },
      });
      if (!record.order?.id) {
        delete record.order;
        throw new Error('Missing order reference');
      }
    } catch (error) {
      if (error instanceof CheckoutLeaseLost) throw error;
      report('order', error, id, receipt.operationId, token);
      session.messages = [
        {
          type: 'error',
          code: 'intervention_required',
          content_type: 'plain',
          content: `Payment succeeded (${receipt.operationId}) but the order could not be created. Recover with the same Idempotency-Key.`,
        },
      ];
      session.updated_at = new Date(now()).toISOString();
      await save();
      return acpError(500, 'processing_error', 'order_failed', 'The order could not be created');
    }
  }
  session.status = 'completed';
  session.messages = [];
  session.links = [];
  session.updated_at = new Date(now()).toISOString();
  await save();
  const responseBody = { ...sessionResponse(record), order: record.order };
  await ctx.finish(200, responseBody, {}, record.revision);
  return json(responseBody, 200);
}

export async function completeCheckout(
  gateway: AgentGateway,
  services: CheckoutServices,
  change: Mutation,
): Promise<Response> {
  const { ctx, record } = change;
  const { session } = record;
  if (session.status === 'completed') {
    const responseBody = { ...sessionResponse(record), order: record.order };
    await ctx.finish(200, responseBody, {}, record.revision);
    return json(responseBody, 200);
  }
  if (session.status === 'canceled')
    return acpError(409, 'invalid_request', 'session_canceled', 'The checkout was canceled');

  const prepared = await preparePayment(services, change);
  if (prepared instanceof Response) return prepared;
  const receipt = await payForCheckout(services, change, prepared);
  if (receipt instanceof Response) return receipt;
  const response = await fulfillCheckout(services, change, prepared, receipt);
  if (response.ok)
    gateway.emit({ type: 'tool_call', tool: 'acp__checkout_complete', agent: ctx.principal.name, ok: true });
  return response;
}
