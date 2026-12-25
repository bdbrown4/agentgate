// ── PAY-3: single-use signed consent ─────────────────────────────────
// One verified AP2 consent is redeemed once and durably bound to one
// economic operation: workers, new client keys and restarts never capture
// again, while the original operation keeps recovering under its own key.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/state.ts';
import { OperationJournal } from '../src/operations.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { Ap2Verifier, checkoutPayload } from '../src/payments/ap2.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import { sha256b64 } from '../src/payments/jose.ts';
import { buildSdJwt, ecKey, publicOf, signJwt } from './fixtures/ap2.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';
import type { Principal } from '../src/types.ts';

const USD = moneyFormat('USD', 2);
const ben: Principal = { id: 'ben', name: 'ben', scopes: ['payments:read', 'payments:pay'], anonymous: false };
const MERCHANT = { id: 'merchant_1', name: 'Mentor Kitchen Supply', website: 'https://kitchen.example' };
const merchantKey = ecKey('consent-merchant');
const surfaceKey = ecKey('consent-surface');
const paymentKey = ecKey('consent-payment');
const TOTAL = money(1299, USD);

/** A distinct signed checkout plus its checkout and payment mandates. */
const freshConsent = (orderId: string) => {
  const checkoutJwt = signJwt(
    checkoutPayload({ merchant: MERCHANT, orderId, items: [{ id: 'widget', title: 'Widget', quantity: 1, unit: TOTAL }], currency: 'USD' }),
    merchantKey,
    { kid: 'consent-merchant' },
  );
  const checkoutHash = sha256b64(checkoutJwt);
  const now = Math.floor(Date.now() / 1000);
  return {
    checkoutJwt,
    checkout: buildSdJwt({ iat: now, exp: now + 600 }, [['vct', 'mandate.checkout.1'], ['checkout_jwt', checkoutJwt], ['checkout_hash', checkoutHash]], surfaceKey).compact,
    payment: buildSdJwt(
      { iat: now, exp: now + 600 },
      [['vct', 'mandate.payment.1'], ['transaction_id', checkoutHash], ['payee', MERCHANT], ['payment_amount', { amount: TOTAL.minor, currency: 'USD' }], ['payment_instrument', { id: 'stub', type: 'card', description: 'Card' }]],
      paymentKey,
    ).compact,
  };
};

function build(store: MemoryStore, sandbox: SandboxMethod) {
  const receipts = new Map<string, PaymentReceipt>();
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    ap2: new Ap2Verifier({ merchant: MERCHANT, trustedMerchantKeys: [publicOf(merchantKey)], trustedCheckoutKeys: [publicOf(surfaceKey)], trustedPaymentKeys: [publicOf(paymentKey)], receiptKey: ecKey('consent-receipt') }),
    host: { methods: [sandbox], receipts: { save: async (r: PaymentReceipt) => { receipts.set(r.operationId, r); }, get: async (id: string) => receipts.get(id) } },
  });
  return engine;
}

const pay = (engine: PaymentsEngine, idempotencyKey: string, mandates: ReturnType<typeof freshConsent>) => engine.pay({
  principal: ben,
  action: 'tool:widget',
  merchant: MERCHANT.name,
  items: [{ id: 'widget', quantity: 1, unit: TOTAL }],
  total: TOTAL,
  idempotencyKey,
  tool: 'widget',
  mandates,
});

const countingSandbox = () => {
  const sandbox = new SandboxMethod();
  const counter = { dispatches: 0 };
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { counter.dispatches += 1; return dispatch.call(sandbox, input); };
  return { sandbox, counter };
};

test('one consent captures once across workers, new client keys and a restart', async () => {
  const store = new MemoryStore();
  const { sandbox, counter } = countingSandbox();
  const consent = freshConsent('order-consent-1');
  // Two workers over the same durable store race with different client keys.
  const results = await Promise.all([pay(build(store, sandbox), 'client-a', consent), pay(build(store, sandbox), 'client-b', consent)]);
  const paid = results.filter((result) => result.result === 'paid').length;
  const declined = results.filter((result) => result.result === 'declined').length;
  assert.equal(paid, 1);
  assert.equal(declined, 1);
  // A restart (new engine) with yet another key is still the same consent.
  const afterRestart = await pay(build(store, sandbox), 'client-c', consent);
  assert.equal(afterRestart.result, 'declined');
  assert.match(afterRestart.note ?? '', /already redeemed/);
  assert.equal(counter.dispatches, 1);
});

test('the original operation keeps recovering under its own key', async () => {
  const store = new MemoryStore();
  const { sandbox, counter } = countingSandbox();
  const consent = freshConsent('order-consent-2');
  const first = await pay(build(store, sandbox), 'recover-1', consent);
  assert.equal(first.result, 'paid');
  const again = await pay(build(store, sandbox), 'recover-1', consent);
  assert.equal(again.result, 'already-paid');
  assert.equal(counter.dispatches, 1);
});

test('a fresh consent for a new checkout pays normally', async () => {
  const store = new MemoryStore();
  const { sandbox, counter } = countingSandbox();
  assert.equal((await pay(build(store, sandbox), 'fresh-1', freshConsent('order-consent-3'))).result, 'paid');
  assert.equal((await pay(build(store, sandbox), 'fresh-2', freshConsent('order-consent-4'))).result, 'paid');
  assert.equal(counter.dispatches, 2);
});

test('a store without atomic add fails closed instead of allowing a replay', async () => {
  const store = new MemoryStore();
  (store as { add?: unknown }).add = undefined;
  const { sandbox, counter } = countingSandbox();
  const result = await pay(build(store, sandbox), 'no-add-1', freshConsent('order-consent-5'));
  assert.equal(result.result, 'declined');
  assert.match(result.note ?? '', /single-use consent/);
  assert.equal(counter.dispatches, 0);
});
