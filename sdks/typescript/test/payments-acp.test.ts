// ── ACP 2026-04-17: the merchant checkout lifecycle over real HTTP ──
// A separate consumer fixture drives all five endpoints and checks the
// wire contracts: Authorization, API-Version, Idempotency-Key, replay,
// conflicts, the Error envelope and the CheckoutSession shapes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import { OperationJournal } from '../src/operations.ts';
import { ToolPolicy } from '../src/policy.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { mountAcp, sandboxAcpMerchant, ACP_SNAPSHOT, type AcpCheckoutTerms } from '../src/payments/acp.ts';
import { SpendBudget } from '../src/payments/budget.ts';
import { Ap2Verifier } from '../src/payments/ap2.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import { sha256b64 } from '../src/payments/jose.ts';
import { buildSdJwt, ecKey, publicOf, signJwt } from './fixtures/ap2.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';
import { validateAcp } from './fixtures/acp/schema.ts';

const USD = moneyFormat('USD', 2);
const MERCHANT = { id: 'merchant_acp', name: 'Mentor Kitchen Supply', website: 'https://kitchen.example' };

const setup = (options: { requireApproval?: boolean; ap2?: boolean; orderFailsOnce?: boolean; budget?: SpendBudget; now?: () => number; ttl?: number; method?: () => string | undefined; store?: MemoryStore; failBefore?: boolean } = {}) => {
  const store = options.store ?? new MemoryStore();
  const sandbox = new SandboxMethod({ behaviors: options.failBefore ? ['fail-before'] : [] });
  const receipts = new Map<string, PaymentReceipt>();
  const journal = new OperationJournal({ store });
  const policy = new ToolPolicy([{ effect: 'allow', tool: '*' }]);
  const gateway = createAgentGateway({
    site: { name: 'Shop Co', url: 'https://shop.example' },
    auth: {
      keys: [
        { key: 'ben-key', name: 'ben', scopes: ['payments:read', 'payments:pay'] },
        { key: 'mallory-key', name: 'mallory', scopes: ['payments:read'] },
        { key: 'katie-key', name: 'katie', scopes: ['payments:read', 'payments:pay'] },
      ],
    },
    mcp: { tools: [] },
    state: store,
    approvals: options.requireApproval ? { require: [], allowAnonymousDecisions: true, describe: () => 'Pay USD 25.98 once to Mentor Kitchen Supply' } : undefined,
  });
  const merchantKey = ecKey('acp-merchant');
  const paymentKey = ecKey('acp-payment');
  const ap2 = options.ap2
    ? new Ap2Verifier({
      merchant: MERCHANT,
      trustedCheckoutKeys: [publicOf(merchantKey)],
      trustedMerchantKeys: [publicOf(merchantKey)],
      trustedPaymentKeys: [publicOf(paymentKey)],
      receiptKey: ecKey('acp-receipt'), now: options.now,
    })
    : undefined;
  const engine = new PaymentsEngine({
    store,
    journal,
    policy,
    budget: options.budget,
    approvals: gateway.approvals,
    ap2,
    host: {
      methods: [sandbox],
      receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) },
    },
  });
  let orderCalls = 0;
  const merchant = sandboxAcpMerchant({
    name: MERCHANT.name,
    catalog: { widget: { name: 'Widget', price: money(1299, USD) }, gadget: { name: 'Gadget', price: money(499, USD) } },
    tokenSecret: 'test-secret',
    ...(options.ap2 ? {
      signCheckout: (terms: AcpCheckoutTerms) => signJwt({
        iss: 'acp-merchant',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600,
        merchant: MERCHANT,
        order_id: terms.id,
        currency: terms.currency,
        totals: { total: terms.total, currency: terms.currency },
        line_items: terms.line_items,
        revision: terms.revision,
      }, merchantKey, { kid: 'acp-merchant' }),
    } : {}),
  });
  let orderFailures = options.orderFailsOnce ? 1 : 0;
  const createOrder = merchant.createOrder;
  merchant.createOrder = (input) => {
    orderCalls += 1;
    if (orderFailures > 0) { orderFailures -= 1; throw new Error('order service down'); }
    return createOrder(input);
  };
  let redeemCalls = 0;
  const redeemToken = merchant.redeemToken;
  merchant.redeemToken = (input) => { redeemCalls += 1; return redeemToken(input); };
  let dispatchCalls = 0;
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { dispatchCalls += 1; return dispatch.call(sandbox, input); };
  const surface = mountAcp(gateway, { engine, merchant, store, method: options.method ?? (() => 'sandbox'), now: options.now, sessionTtlSeconds: options.ttl });
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  // Same principal id the gateway derives for an API key.
  const principalId = (key: string) => `key:${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
  const post = (path: string, body: unknown, headers: Record<string, string>, idem = 'idem-1') =>
    gateway.handle(new Request(`https://shop.example/checkout_sessions${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'api-version': ACP_SNAPSHOT, 'idempotency-key': idem, ...headers },
      body: JSON.stringify(body),
    }));
  const get = (id: string, headers: Record<string, string>) =>
    gateway.handle(new Request(`https://shop.example/checkout_sessions/${id}`, { headers: { 'api-version': ACP_SNAPSHOT, ...headers } }));
  const create = async (headers: Record<string, string>, items = [{ id: 'widget', quantity: 2 }], idem = 'create-1') => {
    const res = await post('', { line_items: items, currency: 'USD', capabilities: {} }, headers, idem);
    return { res, body: await res.json() as Record<string, any> };
  };
  const token = (key = 'ben-key') => merchant.issueToken(principalId(key));
  const mandates = (checkoutJwt: string, amount = 2598) => {
    const hash = sha256b64(checkoutJwt);
    const now = Math.floor(Date.now() / 1000);
    const life = { iat: now, exp: now + 600 };
    return {
      checkout: buildSdJwt(life, [['vct', 'mandate.checkout.1'], ['checkout_jwt', checkoutJwt], ['checkout_hash', hash]], merchantKey).compact,
      payment: buildSdJwt(life, [
        ['vct', 'mandate.payment.1'],
        ['transaction_id', hash],
        ['payee', { id: MERCHANT.id, name: MERCHANT.name }],
        ['payment_amount', { amount, currency: 'USD' }],
      ], paymentKey).compact,
    };
  };
  return { gateway, surface, receipts, engine, sandbox, journal, merchant, ap2, auth, post, get, create, token, mandates, store, orderCalls: () => orderCalls, redeemCalls: () => redeemCalls, dispatchCalls: () => dispatchCalls };
};

test('create returns 201 with an authoritative, host-priced session', async () => {
  const { create, auth } = setup();
  const { res, body } = await create(auth('ben-key'));
  assert.equal(res.status, 201);
  assert.match(body.id, /^cs_/);
  assert.equal(body.status, 'ready_for_payment');
  assert.equal(body.currency, 'USD');
  assert.equal(body.protocol.version, '2026-04-17');
  const total = (s: Record<string, any>) => s.totals.find((t: { type: string }) => t.type === 'total')?.amount;
  assert.equal(body.totals.find((t: { type: string }) => t.type === 'subtotal').amount, 2598);
  assert.equal(total(body), 2598);
  assert.equal(body.line_items[0].unit_amount, 1299);
  assert.ok(Array.isArray(body.line_items[0].totals));
  assert.deepEqual(body.line_items[0].item, { id: 'widget' });
  assert.ok(Array.isArray(body.fulfillment_options));
  assert.ok(Array.isArray(body.messages));
  validateAcp(body, 'CheckoutSession');
});

test('a client price is never trusted: only items and quantities are accepted', async () => {
  const { create, auth } = setup();
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 2, unit_amount: 1 } as { id: string; quantity: number }]);
  assert.equal(body.line_items[0].unit_amount, 1299);
  assert.equal(body.totals.find((t: { type: string }) => t.type === 'total').amount, 2598);
});

test('API-Version is required and must be supported', async () => {
  const { gateway, auth } = setup();
  const noVersion = await gateway.handle(new Request('https://shop.example/checkout_sessions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'x', ...auth('ben-key') }, body: '{}',
  }));
  assert.equal(noVersion.status, 400);
  assert.equal((await noVersion.json()).code, 'api_version_required');
  const wrong = await gateway.handle(new Request('https://shop.example/checkout_sessions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'api-version': '1999-01-01', 'idempotency-key': 'x', ...auth('ben-key') }, body: '{}',
  }));
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).code, 'unsupported_api_version');
});

test('Idempotency-Key is required; a replay returns the same session, a different body conflicts', async () => {
  const { gateway, auth, post, create } = setup();
  const missing = await gateway.handle(new Request('https://shop.example/checkout_sessions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'api-version': ACP_SNAPSHOT, ...auth('ben-key') }, body: JSON.stringify({ line_items: [{ id: 'widget', quantity: 1 }] }),
  }));
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'idempotency_key_required');

  const first = await create(auth('ben-key'), [{ id: 'widget', quantity: 2 }], 'same-key');
  const second = await create(auth('ben-key'), [{ id: 'widget', quantity: 2 }], 'same-key');
  assert.equal(second.res.status, 201);
  assert.equal(second.res.headers.get('idempotent-replayed'), 'true');
  assert.equal(second.body.id, first.body.id);

  const conflict = await post('', { line_items: [{ id: 'gadget', quantity: 1 }], currency: 'USD', capabilities: {} }, auth('ben-key'), 'same-key');
  assert.equal(conflict.status, 422);
  assert.equal((await conflict.json()).code, 'idempotency_conflict');
});

test('GET reads only the owner\'s session', async () => {
  const { create, get, auth } = setup();
  const { body } = await create(auth('ben-key'));
  const own = await get(body.id, auth('ben-key'));
  assert.equal(own.status, 200);
  const read = await own.json();
  assert.equal(read.id, body.id);
  validateAcp(read, 'CheckoutSession');
  const other = await get(body.id, auth('mallory-key'));
  assert.equal(other.status, 404);
});

test('update recalculates totals and bumps the revision', async () => {
  // Local requests can finish within the same millisecond on a fast runner.
  let now = Date.UTC(2026, 11, 18);
  const { create, post, auth } = setup({ now: () => now });
  const { body } = await create(auth('ben-key'));
  assert.equal(body.updated_at, new Date(now).toISOString());
  now += 1000;
  const updated = await post(`/${body.id}`, { line_items: [{ id: 'widget', quantity: 3 }] }, auth('ben-key'), 'upd-1');
  assert.equal(updated.status, 200);
  const next = await updated.json();
  assert.equal(next.totals.find((t: { type: string }) => t.type === 'total').amount, 3897);
  assert.equal(next.line_items[0].quantity, 3);
  assert.equal(next.updated_at, new Date(now).toISOString());
  assert.ok(next.messages.some((m: { code?: string }) => m.code === 'price_change'));
  validateAcp(next, 'CheckoutSession');
});

test('complete pays once, creates one order and replays without a second charge', async () => {
  const { create, post, auth, sandbox, token, orderCalls } = setup();
  const { body } = await create(auth('ben-key'));
  const bodyIn = { payment_data: { handler_id: 'sandbox_token', token: token() } };
  const first = await post(`/${body.id}/complete`, bodyIn, auth('ben-key'), 'done-1');
  assert.equal(first.status, 200);
  const done = await first.json();
  assert.equal(done.status, 'completed');
  assert.equal(done.order.status, 'confirmed');
  assert.equal(done.order.totals.find((t: { type: string }) => t.type === 'total').amount, 2598);
  assert.equal(sandbox.captures, 1);
  assert.equal(orderCalls(), 1);
  validateAcp(done, 'CheckoutSessionWithOrder');

  const replay = await post(`/${body.id}/complete`, bodyIn, auth('ben-key'), 'done-1');
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replayed'), 'true');
  const replayed = await replay.json();
  assert.equal(replayed.order.id, done.order.id);
  validateAcp(replayed, 'CheckoutSessionWithOrder');
  assert.equal(sandbox.captures, 1);
  assert.equal(orderCalls(), 1);
});

test('an invalid or another user\'s token is refused before any payment', async () => {
  const { create, post, auth, sandbox, token } = setup();
  const { body } = await create(auth('ben-key'));
  const bad = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: 'spt_sbx_nope' } }, auth('ben-key'), 'bad-1');
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'invalid_payment_token');
  const foreign = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token('mallory-key') } }, auth('ben-key'), 'bad-2');
  assert.equal(foreign.status, 400);
  assert.equal(sandbox.dispatches.length, 0);
});

test('cancel is consistent: no payment after it, no reversal claimed after completion', async () => {
  const { create, post, auth, token, sandbox } = setup();
  const one = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'c-1');
  const canceled = await post(`/${one.body.id}/cancel`, {}, auth('ben-key'), 'cancel-1');
  assert.equal(canceled.status, 200);
  const canceledBody = await canceled.json();
  assert.equal(canceledBody.status, 'canceled');
  validateAcp(canceledBody, 'CheckoutSession');
  const after = await post(`/${one.body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'pay-after-cancel');
  assert.equal(after.status, 409);
  assert.equal(sandbox.dispatches.length, 0);

  const two = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'c-2');
  await post(`/${two.body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'pay-2');
  const late = await post(`/${two.body.id}/cancel`, {}, auth('ben-key'), 'cancel-2');
  assert.equal(late.status, 409);
  assert.match((await late.json()).message, /refund is a separate operation/);
});

test('a changed total invalidates the earlier approval; the new terms need fresh authority', async () => {
  const { create, post, auth, token, sandbox, gateway } = setup({ requireApproval: true });
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 2 }], 'ra-1');
  // A token is single-use: every attempt carries a fresh one.
  const payload = () => ({ payment_data: { handler_id: 'sandbox_token', token: token() } });
  const first = await post(`/${body.id}/complete`, payload(), auth('ben-key'), 'ra-pay');
  assert.equal(first.status, 202);
  const pending1 = await first.json();
  assert.equal(pending1.status, 'pending_approval');
  const url1 = first.headers.get('location')!;
  assert.ok(url1 && pending1.messages[0].content.includes(url1));
  assert.deepEqual(pending1.links, []);
  const approvalId1 = url1.split('/').pop();

  await post(`/${body.id}`, { line_items: [{ id: 'widget', quantity: 3 }] }, auth('ben-key'), 'ra-update');
  const second = await post(`/${body.id}/complete`, payload(), auth('ben-key'), 'ra-pay');
  assert.equal(second.status, 202);
  const pending2 = await second.json();
  const url2 = second.headers.get('location')!;
  assert.ok(url2 && pending2.messages[0].content.includes(url2));
  assert.notEqual(url2, url1);

  // Approving the OLD terms does not authorize the new ones.
  const decide = (id: string) => gateway.approvals!.decide(id, 'approve', { id: 'ben-1', name: 'ben' });
  await decide(approvalId1!);
  const still = await post(`/${body.id}/complete`, payload(), auth('ben-key'), 'ra-pay');
  assert.equal(still.status, 202);
  assert.equal(sandbox.dispatches.length, 0);

  await decide(url2.split('/').pop()!);
  const paid = await post(`/${body.id}/complete`, payload(), auth('ben-key'), 'ra-pay');
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).status, 'completed');
  assert.equal(sandbox.captures, 1);
});

test('a declined approval dispatches nothing and redeems nothing', async () => {
  const { create, post, auth, token, sandbox, gateway, redeemCalls } = setup({ requireApproval: true });
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'dec-1');
  const first = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'dec-pay');
  const pending = await first.json();
  assert.deepEqual(pending.links, []);
  const approvalId = first.headers.get('location')!.split('/').pop();
  await gateway.handle(new Request(`https://shop.example/approvals/${approvalId}`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=deny',
  }));
  const second = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'dec-pay');
  assert.equal(second.status, 402);
  assert.equal(sandbox.dispatches.length, 0);
  assert.equal(redeemCalls(), 0);
});

test('a token is not redeemed while an approval is pending - only after the payment is authorized', async () => {
  const { create, post, auth, token, gateway, redeemCalls } = setup({ requireApproval: true });
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'pend-1');
  const first = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'pend-pay');
  assert.equal(first.status, 202);
  assert.equal(redeemCalls(), 0); // the buyer's single-use token is untouched
  const pending = await first.json();
  assert.deepEqual(pending.links, []);
  const approvalId = first.headers.get('location')!.split('/').pop();
  const decided = await gateway.approvals!.decide(approvalId!, 'approve', { id: 'katie-1', name: 'katie' });
  assert.ok(decided);
  const second = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'pend-pay');
  assert.equal(second.status, 200);
  assert.equal(redeemCalls(), 1);
});

test('AP2: an ordinary ACP complete never bypasses a configured requirement', async () => {
  const { create, post, auth, token, sandbox } = setup({ ap2: true });
  const { body } = await create(auth('ben-key'));
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'ap2-missing');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'ap2_mandate_required');
  assert.equal(sandbox.dispatches.length, 0);
});

test('AP2-backed completion: the mandates bind to the session\'s own signed checkout', async () => {
  const { create, post, auth, token, sandbox, mandates } = setup({ ap2: true });
  const { body } = await create(auth('ben-key'));
  assert.ok(body.ap2_checkout_jwt);
  const m = mandates(body.ap2_checkout_jwt);
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() }, mandates: m }, auth('ben-key'), 'ap2-ok');
  assert.equal(res.status, 200);
  const done = await res.json();
  assert.equal(done.status, 'completed');
  assert.equal(sandbox.captures, 1);
});

test('AP2: a mandate bound to an older revision is refused after a total change', async () => {
  const { create, post, auth, token, sandbox, mandates } = setup({ ap2: true });
  const { body } = await create(auth('ben-key'));
  const oldMandates = mandates(body.ap2_checkout_jwt);
  await post(`/${body.id}`, { line_items: [{ id: 'widget', quantity: 3 }] }, auth('ben-key'), 'ap2-upd');
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() }, mandates: oldMandates }, auth('ben-key'), 'ap2-stale');
  assert.equal(res.status, 400);
  assert.match((await res.json()).code, /ap2_mandate_rejected/);
  assert.equal(sandbox.dispatches.length, 0);
});

test('a tokenized checkout without AP2 completes through the host handler', async () => {
  const { create, post, auth, token, sandbox } = setup();
  const { body } = await create(auth('ben-key'));
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'tok-only');
  assert.equal(res.status, 200);
  assert.equal(sandbox.captures, 1);
});

test('a completed session returns the same order to the owner and nothing to others', async () => {
  const { create, post, get, auth, token } = setup();
  const { body } = await create(auth('ben-key'));
  await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'own-1');
  const own = await get(body.id, auth('ben-key'));
  const ownBody = await own.json();
  assert.equal(ownBody.status, 'completed');
  assert.equal(ownBody.order.status, 'confirmed');
  const other = await get(body.id, auth('mallory-key'));
  assert.equal(other.status, 404);
});


test('an in-flight Idempotency-Key is claimed atomically: a second worker cannot execute it', async () => {
  const { auth, post, merchant } = setup();
  const body = { line_items: [{ id: 'widget', quantity: 1 }], currency: 'USD', capabilities: {} };
  let started!: () => void, unblock!: () => void;
  const ready = new Promise<void>(r => { started = r; });
  const wait = new Promise<void>(r => { unblock = r; });
  const price = merchant.lineItems;
  merchant.lineItems = async items => { started(); await wait; return price(items); };
  const send = () => post('', body, auth('ben-key'), 'race-key');
  const first = send();
  await ready;
  try {
    const second = await send();
    assert.equal(second.status, 409);
    assert.equal((await second.json()).code, 'idempotency_in_flight');
  } finally { unblock(); }
  const created = await first;
  assert.equal(created.status, 201);
  assert.deepEqual(await (await send()).json(), await created.json());
});

test('a paid-but-order-failed completion recovers on retry: one payment, one redemption, one order', async () => {
  const { create, post, auth, token, orderCalls, redeemCalls } = setup({ orderFailsOnce: true });
  const { body: session } = await create(auth('ben-key'));
  const handlerId = session.capabilities.payment.handlers[0].id;
  const complete = (idem: string) => post(`/${session.id}/complete`, { payment_data: { handler_id: handlerId, token: token() } }, auth('ben-key'), idem);
  const first = await complete('pay-1');
  assert.equal(first.status, 500);
  assert.equal((await first.json() as Record<string, any>).code, 'order_failed');
  const retry = await complete('pay-1');
  assert.equal(retry.status, 200);
  const done = await retry.json() as Record<string, any>;
  assert.ok(done.order);
  assert.equal(done.status, 'completed');
  // The order was attempted twice; the payment and its token redemption once.
  assert.equal(orderCalls(), 2);
  assert.equal(redeemCalls(), 1);
});

test('a paid checkout retried under a NEW client key still captures once', async () => {
  const { create, post, auth, token, orderCalls, redeemCalls, dispatchCalls } = setup({ orderFailsOnce: true });
  const { body: session } = await create(auth('ben-key'));
  const handlerId = session.capabilities.payment.handlers[0].id;
  const complete = (idem: string) => post(`/${session.id}/complete`, { payment_data: { handler_id: handlerId, token: token() } }, auth('ben-key'), idem);
  const first = await complete('pay-1');
  assert.equal(first.status, 500);
  // The client retries with a different Idempotency-Key: the checkout, not the
  // key, is the economic identity, so there is still one capture.
  const retry = await complete('pay-2');
  assert.equal(retry.status, 200);
  const done = await retry.json() as Record<string, any>;
  assert.equal(done.status, 'completed');
  assert.ok(done.order);
  assert.equal(dispatchCalls(), 1);
  assert.equal(redeemCalls(), 1);
  assert.equal(orderCalls(), 2);
});

test('an update or cancel is refused while a payment is in flight or unresolved', async () => {
  const { create, post, auth, token } = setup({ orderFailsOnce: true });
  const { body: session } = await create(auth('ben-key'));
  const handlerId = session.capabilities.payment.handlers[0].id;
  const first = await post(`/${session.id}/complete`, { payment_data: { handler_id: handlerId, token: token() } }, auth('ben-key'), 'busy-1');
  assert.equal(first.status, 500);
  const update = await post(`/${session.id}`, { line_items: [{ id: 'gadget', quantity: 1 }] }, auth('ben-key'), 'busy-2');
  assert.equal(update.status, 409);
  assert.equal(((await update.json()) as Record<string, any>).code, 'payment_in_progress');
  const cancel = await post(`/${session.id}/cancel`, {}, auth('ben-key'), 'busy-3');
  assert.equal(cancel.status, 409);
  // The payment stayed recoverable: a retry finishes the order.
  const retry = await post(`/${session.id}/complete`, { payment_data: { handler_id: handlerId, token: token() } }, auth('ben-key'), 'busy-4');
  assert.equal(retry.status, 200);
  assert.equal(((await retry.json()) as Record<string, any>).status, 'completed');
});

test('an idempotency key is scoped to its authenticated owner', async () => {
  const { create, auth } = setup();
  const one = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'shared-key');
  const two = await create(auth('katie-key'), [{ id: 'widget', quantity: 1 }], 'shared-key');
  assert.equal(one.res.status, 201);
  assert.equal(two.res.status, 201);
  // Independent callers with the same client key never share a record.
  assert.notEqual(one.body.id, two.body.id);
  // The same owner replaying the same key gets the same session.
  const again = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'shared-key');
  assert.equal(again.body.id, one.body.id);
});

test('the sandbox ACP merchant needs an explicit token secret in production', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const catalog = { widget: { name: 'Widget', price: money(1299, USD) } };
  try {
    assert.throws(() => sandboxAcpMerchant({ catalog }), /explicit secret in production/);
    assert.ok(sandboxAcpMerchant({ catalog, tokenSecret: 'explicit-secret' }));
  } finally {
    process.env.NODE_ENV = previous;
  }
});

test('malformed line items create no session and touch no merchant state', async () => {
  const { create, auth, orderCalls, redeemCalls, dispatchCalls } = setup();
  const bad = [
    [{ id: 'widget', quantity: 0 }],
    [{ id: 'widget', quantity: 1.5 }],
    [{ id: 'widget', quantity: 1001 }],
    [{ id: 'not-in-the-catalog', quantity: 1 }],
    [{ id: 'widget', quantity: '2' as unknown as number }],
  ];
  for (const [index, items] of bad.entries()) {
    const { res } = await create(auth('ben-key'), items, `bad-${index}`);
    assert.equal(res.status, 400, JSON.stringify(items));
  }
  assert.equal(orderCalls(), 0);
  assert.equal(redeemCalls(), 0);
  assert.equal(dispatchCalls(), 0);
});

test('a budget refusal happens before any order, redemption or dispatch', async () => {
  const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perWindow: 100, windowSeconds: 3600 }] });
  const { create, post, auth, token, orderCalls, redeemCalls, dispatchCalls } = setup({ budget });
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 2 }], 'budget-1');
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: token() } }, auth('ben-key'), 'budget-pay');
  assert.equal(res.status, 402);
  const error = await res.json() as any;
  assert.match(error.message, /spend limit|cap/i);
  assert.equal(orderCalls(), 0);
  assert.equal(redeemCalls(), 0);
  assert.equal(dispatchCalls(), 0);
});

test('the payment token never appears in a response or in stored state', async () => {
  const { create, post, get, auth, token, store } = setup();
  const { body } = await create(auth('ben-key'), [{ id: 'widget', quantity: 1 }], 'leak-1');
  const tok = token();
  const res = await post(`/${body.id}/complete`, { payment_data: { handler_id: 'sandbox_token', token: tok } }, auth('ben-key'), 'leak-pay');
  assert.equal(res.status, 200);
  assert.ok(!(await res.clone().text()).includes(tok));
  const read = await get(body.id, auth('ben-key'));
  assert.ok(!(await read.text()).includes(tok));
  for (const key of await store.list()) {
    const value = await store.get(key);
    assert.ok(!JSON.stringify(value).includes(tok), `the token leaked into ${key}`);
  }
});

test('a mutation key cannot replay an unrelated session and canonical reordered input replays correctly', async () => {
  const {create,auth,post,get}=setup();
  const headers=auth('ben-key');
  const a=(await create(headers)).body;
  const b=(await create(headers,undefined,'other')).body;
  const first=await post('/'+a.id,{buyer:{name:'a',phone:'123'}},headers,'edit');
  assert.equal(first.status,200);
  const replay=await post('/'+a.id,{buyer:{phone:'123',name:'a'}},headers,'edit');
  assert.equal(replay.headers.get('idempotent-replayed'),'true');
  const canceled=await post('/'+a.id+'/cancel',{},headers,'cancel-shared');
  assert.equal((await canceled.json()).id,a.id);
  const second=await post('/'+b.id+'/cancel',{},headers,'cancel-shared');
  assert.equal((await second.json()).id,b.id);
  assert.equal((await (await get(b.id,headers)).json()).status,'canceled');
});

test('a checkout without scopes neither sees replay data nor modifies a session after losing access',async()=>{
  const store=new MemoryStore();
  const actor={id:'a',name:'a',scopes:['payments:pay'],anonymous:false};
  const gateway=createAgentGateway({site:{name:'Test',url:'https://shop.example'},mcp:{tools:[]},state:store,
    auth:{verify:()=>({...actor})}});
  const merchant=sandboxAcpMerchant({catalog:{bread:{name:'Bread',price:money(100,USD)}}});
  mountAcp(gateway,{merchant,store,engine:new PaymentsEngine({store,journal:new OperationJournal({store}),host:{methods:[new SandboxMethod()]}})});
  const submit=(path:string,body:unknown)=>gateway.handle(new Request('https://shop.example/checkout_sessions'+path,{
    method:'POST',headers:{authorization:'Bearer token','content-type':'application/json','idempotency-key':'retry','api-version':ACP_SNAPSHOT},
    body:JSON.stringify(body)}));
  const data={line_items:[{id:'bread',quantity:1}]};
  const created=await submit('',data);
  assert.equal(created.status,201);
  const {id}=await created.json();
  actor.scopes=[];
  for(const reply of [await submit('',data),await submit('/'+id,{}),await submit('/'+id+'/cancel',{})]){
    assert.equal(reply.status,403);
    assert.equal((await reply.json()).code,'insufficient_scope');
  }
});

test('a session-bound sandbox token is refused before any operation on another checkout',async()=>{
  const {auth,create,merchant,post,dispatchCalls}=setup();
  const headers=auth('ben-key');
  const {body}=await create(headers);
  const token=merchant.issueToken('key:'+createHash('sha256').update('ben-key').digest('hex').slice(0,8),'another');
  const res=await post('/'+body.id+'/complete',{payment_data:{handler_id:'sandbox_token',token}},headers);
  assert.equal(res.status,400);
  assert.equal(dispatchCalls(),0);
});

test('a merchant fault cannot echo a payment token back into error JSON or session state',async()=>{
  const {auth,create,merchant,post,store,token}=setup();
  const headers=auth('ben-key');
  const {body}=await create(headers);
  const secret=token();
  merchant.redeemToken=async()=>{throw Error('processor rejected '+secret);};
  const res=await post('/'+body.id+'/complete',{payment_data:{handler_id:'sandbox_token',token:secret}},headers);
  assert.equal(res.status,500);
  assert.ok(!(await res.text()).includes(secret));
  for(const k of await store.list())assert.ok(!JSON.stringify(await store.get(k)).includes(secret));
});

test('a session mutation is serialized even across distinct request keys',async()=>{
  const {auth,create,merchant,post,get,orderCalls,dispatchCalls}=setup();
  const headers=auth('ben-key');
  const {body}=await create(headers);
  const latch = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const entered = latch();
  const unblock = latch();
  const read=merchant.lineItems;
  merchant.lineItems=async lines=>{entered.resolve();await unblock.promise;return read(lines);};
  const edit=post('/'+body.id,{line_items:[{id:'gadget',quantity:1}]},headers,'a');
  await entered.promise;
  const cancel=await post('/'+body.id+'/cancel',{},headers,'b');
  unblock.resolve();
  assert.equal((await edit).status,200);
  assert.equal(cancel.status,409);
  assert.equal((await cancel.json()).code,'payment_in_progress');
  assert.equal((await (await get(body.id,headers)).json()).line_items[0].id,'gadget');
  assert.equal(orderCalls()+dispatchCalls(),0);
});

test('payment entry points refuse non-object JSON and ignore client fields when asking for prices',async()=>{
  const {auth,post,merchant}=setup();
  const headers=auth('ben-key');
  assert.equal((await post('',null,headers,'obj')).status,400);
  let received:unknown;
  const read=merchant.lineItems;
  merchant.lineItems=items=>{received=items;return read(items);};
  const res=await post('',{line_items:[{id:'widget',quantity:1,unit_amount:1,discount:1299}]},headers,'fields');
  assert.equal(res.status,201);
  assert.deepEqual(received,[{id:'widget',quantity:1}]);
});
test('a merchant cannot change the order silently by returning different quantities or a mixed asset', async () => {
  const { create, auth, merchant } = setup();
  const price = merchant.lineItems;
  merchant.lineItems = async (lines) => (await price(lines)).map((line) => ({ ...line, quantity: 3 }));
  assert.equal((await create(auth('ben-key'))).res.status, 400);
  const catalog = { bread: { name: 'Bread', price: money(600, USD) } };
  assert.throws(() => sandboxAcpMerchant({ catalog, currency: 'EUR' }), /currency/);
  assert.throws(() => sandboxAcpMerchant({ catalog, shipping: money(500, moneyFormat('JPY', 0)) }), /currency/);
});

test('a malformed session id is rejected without an internal error', async () => {
  const { auth, get, post } = setup();
  const headers = auth('ben-key');
  assert.equal((await get('%E1', headers)).status, 400);
  assert.equal((await post('/%E1', {}, headers)).status, 400);
  assert.equal((await post('/bad%2Fcancel', {}, headers)).status, 400);
});

test('merchant pricing diagnostics stay out of checkout errors', async () => {
  const { auth, merchant, post, create } = setup();
  const headers = auth('ben-key');
  const id = (await create(headers)).body.id;
  merchant.totals = () => { throw Error('private test diagnostic'); };
  for (const path of ['', '/' + id]) {
    const res = await post(path, { line_items: [{ id: 'widget', quantity: 1 }] }, headers, 'pricing');
    assert.equal(res.status, 400);
    assert.ok(!(await res.text()).includes('private test diagnostic'));
  }
});

function instrument(token: string) {
  return { payment_data: { handler_id: 'sandbox_token', instrument: {
    type: 'card', credential: { type: 'token', token },
  } } };
}

test('the same terms accept a fresh payment only after a definitive failure', async () => {
  const { auth, create, post, token, sandbox, orderCalls } = setup({ failBefore: true });
  const headers = auth('ben-key');
  const { body } = await create(headers);
  const complete = (key: string) => post('/'+body.id+'/complete', { ...instrument(token()), buyer: { name: 'Ada' } }, headers, key);
  assert.equal((await complete('first')).status, 502);
  const result = await complete('second');
  assert.equal(result.status, 200);
  assert.equal((await result.json()).buyer.name, 'Ada');
  assert.equal(sandbox.dispatches.length, 2);
  assert.notEqual(sandbox.dispatches[0].idempotencyKey, sandbox.dispatches[1].idempotencyKey);
  assert.equal((await complete('third')).status, 200);
  assert.equal(orderCalls(), 1);
});

test('expired checkout and expired mandates can finish a paid order without a fresh payment', async () => {
  let clock = Date.now();
  const now = () => clock;
  const { auth, create, post, token, mandates, orderCalls, dispatchCalls, redeemCalls } = setup({
    ap2: true, orderFailsOnce: true, ttl: 60, now, store: new MemoryStore({ now }),
  });
  const headers = auth('ben-key');
  const { body } = await create(headers);
  const payload = { ...instrument(token()), mandates: mandates(body.ap2_checkout_jwt) };
  const complete = (key: string) => post('/'+body.id+'/complete', payload, headers, key);
  assert.equal((await complete('first')).status, 500);
  clock += 720_000;
  assert.equal((await complete('second')).status, 200);
  assert.deepEqual([dispatchCalls(), redeemCalls(), orderCalls()], [1, 1, 2]);
});

test('refunded receipts cannot create orders during recovery', async () => {
  const { auth, create, post, token, receipts, dispatchCalls, orderCalls } = setup({ orderFailsOnce: true });
  const headers = auth('ben-key');
  const { body } = await create(headers);
  const complete = () => post('/'+body.id+'/complete', instrument(token()), headers);
  assert.equal((await complete()).status, 500);
  for (const [id, r] of receipts) receipts.set(id, { ...r, status: 'refunded' });
  const retry = await complete();
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, 'payment_refunded');
  assert.deepEqual([dispatchCalls(), orderCalls()], [1, 1]);
});

test('bad handler mapping and pre-dispatch exception leave the checkout editable', async () => {
  for (const method of [() => undefined, () => 'missing-method']) {
    const { auth, create, post, token, dispatchCalls } = setup({ method });
    const headers = auth('ben-key');
    const { body } = await create(headers);
    const done = await post('/'+body.id+'/complete', instrument(token()), headers);
    assert.equal(done.status, method() ? 502 : 400);
    assert.equal((await post('/'+body.id, { buyer: { name: 'A' } }, headers)).status, 200);
    assert.equal((await post('/'+body.id+'/cancel', {}, headers)).status, 200);
    assert.equal(dispatchCalls(), 0);
  }
});

test('only advertised fulfillment can change the quoted and collected amount', async () => {
  const { auth, create, post, token, merchant, sandbox } = setup();
  const headers = auth('ben-key');
  merchant.fulfillmentOptions = () => ['regular','express'].map(id => ({ type: 'shipping', id }));
  merchant.totals = (lines, selections) => {
    const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unit_amount, 0);
    const shipping = selections[0]?.optionId === 'express' ? 750 : 0;
    return { subtotal, shipping, total: subtotal + shipping, currency: 'USD' };
  };
  const { body } = await create(headers);
  const choose = (id: string, items = ['widget']) => post('/'+body.id, {
    selected_fulfillment_options: [{ type: 'shipping', shipping: { option_id: id, item_ids: items } }],
  }, headers, 'pick');
  assert.equal((await choose('unsupported')).status, 400);
  assert.equal((await choose('express', ['gadget'])).status, 400);
  assert.equal((await choose('express', ['widget','widget'])).status, 400);
  const reply = await choose('express');
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).totals.at(-1).amount, 3348);
  assert.equal((await post('/'+body.id+'/complete', instrument(token()), headers)).status, 200);
  assert.equal(sandbox.dispatches[0].amount.minor, 3348);
});

test('checkout bounds apply before expensive pricing and to the persisted record', async () => {
  const { auth, post, merchant, store } = setup();
  const headers = auth('ben-key');
  const basket = [{ id: 'widget', quantity: 1 }];
  assert.equal((await post('', { line_items: Array(501).fill(basket[0]) }, headers)).status, 400);
  merchant.lineItems = () => [{ ...basket[0], unit_amount: 30, name: 'x'.repeat(1_048_576) }];
  assert.equal((await post('', { line_items: basket }, headers)).status, 400);
  assert.deepEqual(await store.list('acp:session:'), []);
});

test('checkout requires atomic state, known ISO precision and unambiguous credentials', async () => {
  const { auth, create, post, merchant, gateway, engine, token } = setup();
  const store = new MemoryStore();
  Object.assign(store, { add: undefined });
  assert.throws(() => mountAcp(gateway, { store, merchant, engine }), /atomic/);
  assert.throws(() => mountAcp(gateway, { store: new MemoryStore(), merchant: { ...merchant, currency: 'ZZZ' }, engine }), /currency/);
  for (const [currency, decimals] of [['JPY',0], ['KWD',3], ['CLF',4]] as const) {
    const shop = sandboxAcpMerchant({ currency, catalog: { cake: { name: 'Cake', price: money(500, moneyFormat(currency, decimals)) } }, tokenSecret: 'test-secret' });
    assert.equal(shop.currency, currency);
  }
  const headers = auth('ben-key');
  const { body } = await create(headers);
  const mixed = { payment_data: { ...instrument(token()).payment_data, token: token() } };
  assert.equal((await post('/'+body.id+'/complete', mixed, headers)).status, 400);
});

test('request and mutation leases expire independently of the reply and never displace a successor', async () => {
  const { CheckoutLease } = await import('../src/payments/acp-lease.ts');
  let ms = 1;
  const store = new MemoryStore({ now: () => ms });
  const key = 'acp:mutation:demo';
  const a = (await CheckoutLease.acquire(store, key, { active: true }))!;
  try {
    assert.equal(await CheckoutLease.acquire(store, key, { active: true }), undefined);
    ms += 31_000;
    const b = (await CheckoutLease.acquire(store, key, { active: true }))!;
    try {
      await assert.rejects(a.finish({ id: 'old' }, 86400));
      await a.release();
      await b.check();
      await b.finish({ id: 'new' }, 86400);
      ms += 60_000;
      assert.deepEqual(await store.get(key), { id: 'new' });
    } finally { await b.release(); }
  } finally { await a.release(); }
});

test('an interrupted lease release is retried without delaying the next request', async () => {
  const { CheckoutLease } = await import('../src/payments/acp-lease.ts');
  class Intermittent extends MemoryStore {
    failed = false;
    override async compareAndSet<T>(key: string, expected: T, next: T, ttl?: number) {
      if (!this.failed && (next as { status?: string })?.status === 'released') {
        this.failed = true;
        throw new Error('test write interrupted');
      }
      return super.compareAndSet(key, expected, next, ttl);
    }
  }
  const store = new Intermittent();
  const key = 'acp:mutation:later';
  const first = (await CheckoutLease.acquire(store, key, { active:true }))!;
  await first.release();
  const next = await CheckoutLease.acquire(store, key, { active:true });
  assert.ok(store.failed && next);
  await next.release();
});
