// ── AP2 v0.2 mandate verification ────────────────────────────────────
// Direct and delegated modes, merchant role, credential-provider boundary,
// receipts, and the negative matrix (changed recipient, total, currency,
// expiry, subject, checkout revision, revoked authority).

import test from 'node:test';
import assert from 'node:assert/strict';
import { Ap2Verifier, Ap2Error, checkoutPayload, readCheckoutTotal } from '../src/payments/ap2.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import { sha256b64 } from '../src/payments/jose.ts';
import { buildSdJwt, ecKey, edKey, publicOf, signJwt, withKeyBinding } from './fixtures/ap2.ts';

const USD = moneyFormat('USD', 2);
const merchant = { id: 'merchant_1', name: 'Mentor Kitchen Supply', website: 'https://kitchen.example' };
const merchantKey = ecKey('merchant-key-1');
const surfaceKey = ecKey('surface-key-1');
const providerKey = edKey('provider-key-1');
const receiptKey = ecKey('receipt-key-1');

const verifier = (extra: ConstructorParameters<typeof Ap2Verifier>[0] extends infer O ? Partial<O> : never = {}) =>
  new Ap2Verifier({
    merchant,
    trustedMerchantKeys: [publicOf(merchantKey)],
    trustedCheckoutKeys: [publicOf(surfaceKey)],
    trustedPaymentKeys: [publicOf(providerKey)],
    receiptKey,
    receiptIssuer: 'merchant_1',
    ...extra,
  });

const checkoutJwt = (totalMinor = 2598, currency = 'USD') =>
  signJwt(checkoutPayload({
    merchant,
    orderId: 'order-1',
    items: [{ id: 'widget', title: 'Widget', quantity: 2, unit: money(Math.round(totalMinor / 2), USD) }],
    currency,
  }), merchantKey, { kid: 'merchant-key-1' });

const checkoutMandate = (jwt: string, options: { signer?: typeof surfaceKey } = {}) =>
  buildSdJwt(
    { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 },
    [
      ['vct', 'mandate.checkout.1'],
      ['checkout_jwt', jwt],
      ['checkout_hash', sha256b64(jwt)],
    ],
    options.signer ?? surfaceKey,
  ).compact;

const paymentMandate = (checkoutHash: string, amountMinor = 2598, currency = 'USD', payee = merchant, overrides: Record<string, unknown> = {}) =>
  buildSdJwt(
    { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 },
    [
      ['vct', 'mandate.payment.1'],
      ['transaction_id', checkoutHash],
      ['payee', payee],
      ['payment_amount', { amount: amountMinor, currency }],
      ['payment_instrument', { id: 'stub', type: 'card', description: 'Card ••••4242' }],
      ...Object.entries(overrides),
    ],
    providerKey,
  ).compact;

test('a valid direct checkout mandate verifies and yields a verifiable receipt', async () => {
  const jwt = checkoutJwt();
  const mandate = checkoutMandate(jwt);
  const result = await verifier().verifyCheckoutMandate(mandate, {
    checkoutJwt: jwt,
    expected: { merchantId: merchant.id, total: money(2598, USD) },
  });
  assert.equal(result.mode, 'direct');
  assert.equal(result.checkoutHash, sha256b64(jwt));
  const receipt = verifier().verifyReceipt(result.receipt, { keys: [publicOf(receiptKey)], kind: 'checkout', mandateHash: sha256b64(mandate) });
  assert.equal(receipt.status, 'Success');
  assert.equal(receipt.iss, 'merchant_1');
});

test('a mandate bound to a different checkout revision is rejected', async () => {
  const jwt = checkoutJwt();
  const mandate = checkoutMandate(jwt);
  const otherJwt = checkoutJwt(2598);
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(mandate, { checkoutJwt: otherJwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'mismatched_terms',
  );
});

test('a changed total in the signed checkout is rejected against the expected view', async () => {
  const jwt = checkoutJwt(2598);
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(checkoutMandate(jwt), { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(1, USD) } }),
    /not the expected/,
  );
});

test('a tampered mandate signature is rejected', async () => {
  const jwt = checkoutJwt();
  const mandate = checkoutMandate(jwt);
  const parts = mandate.split('~');
  const jws = parts[0].split('.');
  const signature = Buffer.from(jws[2], 'base64url');
  signature[0] ^= 0xff;
  const tampered = [[jws[0], jws[1], signature.toString('base64url')].join('.'), ...parts.slice(1)].join('~');
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(tampered, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'invalid_credential',
  );
});

test('a mandate signed by an untrusted key is rejected (revoked authority)', async () => {
  const rogue = ecKey('rogue');
  const jwt = checkoutJwt();
  const mandate = checkoutMandate(jwt, { signer: rogue });
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(mandate, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'invalid_credential',
  );
});

test('an expired mandate is rejected', async () => {
  const jwt = checkoutJwt();
  const past = Math.floor(Date.now() / 1000) - 7200;
  const mandate = buildSdJwt(
    { iat: past, exp: past + 60 },
    [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]],
    surfaceKey,
  ).compact;
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(mandate, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'expired',
  );
});

test('a wrong vct is rejected', async () => {
  const jwt = checkoutJwt();
  const now = Math.floor(Date.now() / 1000);
  const mandate = buildSdJwt({ iat: now, exp: now + 600 }, [['vct', 'mandate.payment.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]], surfaceKey).compact;
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(mandate, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'invalid_mandate',
  );
});

test('a valid payment mandate verifies against the checkout hash, payee and amount', async () => {
  const jwt = checkoutJwt();
  const result = await verifier().verifyPaymentMandate(paymentMandate(sha256b64(jwt)), {
    checkoutHash: sha256b64(jwt),
    payee: merchant,
    amount: money(2598, USD),
  });
  assert.equal(result.mode, 'direct');
  assert.equal(result.verifiedBy, 'local-crypto');
});

test('a payment mandate for a different checkout, amount, currency or payee is rejected', async () => {
  const hash = sha256b64(checkoutJwt());
  const v = verifier();
  await assert.rejects(() => v.verifyPaymentMandate(paymentMandate('some-other-hash'), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) }), /different checkout/);
  await assert.rejects(() => v.verifyPaymentMandate(paymentMandate(hash, 1), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) }), /is not 2598/);
  await assert.rejects(() => v.verifyPaymentMandate(paymentMandate(hash, 2598, 'EUR'), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) }), /is not 2598/);
  await assert.rejects(() => v.verifyPaymentMandate(paymentMandate(hash, 2598, 'USD', { id: 'merchant_2', name: 'Other', website: 'https://other.example' }), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) }), /different payee/);
});

test('delegated mode: an open mandate chain with a key-bound closed mandate verifies', async () => {
  const holder = ecKey('holder');
  const jwt = checkoutJwt();
  const open = buildSdJwt(
    { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 },
    [
      ['vct', 'mandate.checkout.open.1'],
      ['cnf', { jwk: publicOf(holder) }],
      ['constraints', [{ type: 'payment.amount_range', currency: 'USD', max: 5000, min: 0 }]],
    ],
    surfaceKey,
  );
  const t = Math.floor(Date.now() / 1000);
  const forParent = (parent: string) => withKeyBinding(buildSdJwt(
    { iat: t, exp: t + 600, sd_hash: sha256b64(parent) },
    [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]],
    holder,
  ), holder, { aud: merchant.id, nonce: 'n-1' });
  const bound = forParent(open.compact);
  const result = await verifier().verifyCheckoutMandate(bound, {
    checkoutJwt: jwt,
    expected: { merchantId: merchant.id, total: money(2598, USD) },
    openMandates: [open.compact],
    nonce: 'n-1',
  });
  assert.equal(result.mode, 'delegated');

  // Amount constraint violation.
  const tight = buildSdJwt(
    { iat: t, exp: t + 600 },
    [['vct', 'mandate.checkout.open.1'], ['cnf', { jwk: publicOf(holder) }], ['constraints', [{ type: 'payment.amount_range', currency: 'USD', max: 100 }]]],
    surfaceKey,
  );
  const bound2 = forParent(tight.compact);
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(bound2, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) }, openMandates: [tight.compact], nonce: 'n-1' }),
    (error: Error) => error instanceof Ap2Error && error.code === 'unresolved_constraint',
  );

  // An unknown constraint must fail, never silently pass.
  const unknown = buildSdJwt(
    { iat: t, exp: t + 600 },
    [['vct', 'mandate.checkout.open.1'], ['cnf', { jwk: publicOf(holder) }], ['constraints', [{ type: 'checkout.future_thing', whatever: true }]]],
    surfaceKey,
  );
  const bound3 = forParent(unknown.compact);
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(bound3, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) }, openMandates: [unknown.compact], nonce: 'n-1' }),
    (error: Error) => error instanceof Ap2Error && error.code === 'unresolved_constraint',
  );
});

test('a closed mandate from an agent audience without its open chain is refused, not downgraded', async () => {
  const holder = ecKey('holder');
  const jwt = checkoutJwt();
  const nowSec = Math.floor(Date.now() / 1000);
  const closedIssuer = buildSdJwt(
    { aud: merchant.id, iat: nowSec, exp: nowSec + 600 },
    [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]],
    holder,
  );
  // holder is not a trusted checkout key -> the chain would be required anyway.
  await assert.rejects(
    () => new Ap2Verifier({ merchant, trustedCheckoutKeys: [publicOf(holder)], receiptKey }).verifyCheckoutMandate(closedIssuer.compact, {
      checkoutJwt: jwt,
      expected: { merchantId: merchant.id, total: money(2598, USD) },
    }),
    (error: Error) => error instanceof Ap2Error && error.code === 'unsupported_mode',
  );
});

test('the credential-provider adapter is the authority when configured', async () => {
  const hash = sha256b64(checkoutJwt());
  const accept = new Ap2Verifier({
    merchant,
    trustedCheckoutKeys: [publicOf(surfaceKey)],
    trustedPaymentKeys: [publicOf(providerKey)],
    receiptKey,
    credentialProvider: {
      name: 'test-credential-provider',
      supports: { modes: ['direct'], algorithms: ['ES256'] },
      verifyPaymentMandate: async () => ({ ok: true, reference: 'cp-ref-1' }),
    },
  });
  const ok = await accept.verifyPaymentMandate(paymentMandate(hash), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) });
  assert.equal(ok.verifiedBy, 'test-credential-provider');
  assert.equal(ok.reference, 'cp-ref-1');

  const reject = new Ap2Verifier({
    merchant,
    trustedCheckoutKeys: [publicOf(surfaceKey)],
    trustedPaymentKeys: [publicOf(providerKey)],
    receiptKey,
    credentialProvider: {
      name: 'test-credential-provider',
      supports: { modes: ['direct'], algorithms: ['ES256'] },
      verifyPaymentMandate: async () => ({ ok: false, error: 'instrument not authorized' }),
    },
  });
  await assert.rejects(
    () => reject.verifyPaymentMandate(paymentMandate(hash), { checkoutHash: hash, payee: merchant, amount: money(2598, USD) }),
    /instrument not authorized/,
  );
});

test('money is read exactly from a checkout payload - no float rounding', () => {
  assert.equal(readCheckoutTotal({ totals: { total: 2598, currency: 'usd' } }).minor, 2598);
  assert.equal(readCheckoutTotal({ total_price: 199.0, currency: 'USD' }).minor, 19900);
  assert.throws(() => readCheckoutTotal({ total_price: 1.005, currency: 'USD' }), /precision/);
});

test('a mandate with no expiry is rejected - credentials must expire', async () => {
  const jwt = checkoutJwt();
  const mandate = buildSdJwt(
    { iat: Math.floor(Date.now() / 1000) },
    [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]],
    surfaceKey,
  ).compact;
  await assert.rejects(
    () => verifier().verifyCheckoutMandate(mandate, { checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) } }),
    (error: Error) => error instanceof Ap2Error && error.code === 'invalid_credential' && /must expire/.test(error.message),
  );
});

test('checking expected checkout lines and revision is independent of checking its total', async () => {
  const jwt = checkoutJwt();
  const view = { checkoutJwt: jwt, expected: { total: money(2598, USD), merchantId: merchant.id } };
  const check = (extra: object) => verifier().verifyCheckoutMandate(checkoutMandate(jwt), {
    ...view, expected: { ...view.expected, ...extra },
  });
  await check({ lineItems: [{ id: 'widget', quantity: 2 }] });
  await assert.rejects(() => check({ lineItems: [{ id: 'gadget', quantity: 2 }] }), /line items/i);
  await assert.rejects(() => check({ revision: '7' }), /revision/i);
  await assert.rejects(() => check({ total: money(2598, moneyFormat('USD', 3)) }), /total/i);
});

test('requested holder proof and a nonce must be satisfied, with the supplied verifier clock', async () => {
  const jwt = checkoutJwt();
  const expected = { merchantId: merchant.id, total: money(2598, USD) };
  await assert.rejects(() => verifier().verifyCheckoutMandate(checkoutMandate(jwt), {
    checkoutJwt: jwt, expected, nonce: 'buyer',
  }), /binding/i);
  const t = Math.floor(Date.now() / 1000);
  const holder = ecKey('known-holder');
  const closed = buildSdJwt({ iat: t, exp: t + 600, cnf: { jwk: publicOf(holder) } },
    [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]], surfaceKey);
  const bound = withKeyBinding(closed, holder, { aud: merchant.id, nonce: 'buyer', iat: t });
  await assert.rejects(() => verifier({ now: () => (t + 400) * 1000 }).verifyCheckoutMandate(bound, {
    checkoutJwt: jwt, expected, nonce: 'buyer',
  }), /expired/);
});

test('the declared disclosure algorithm, membership and unique claim names are enforced', async () => {
  const jwt = checkoutJwt();
  const exp = Math.floor(Date.now() / 1000) + 600;
  const claims = { exp, vct: 'mandate.checkout.1', checkout_jwt: jwt, checkout_hash: sha256b64(jwt) };
  const verify = (token: string) => verifier().verifyCheckoutMandate(token, {
    checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) },
  });
  await assert.rejects(() => verify(signJwt({ ...claims, _sd_alg: 'unsupported' }, surfaceKey) + '~'));
  await assert.rejects(() => verify(buildSdJwt(claims, [['vct', claims.vct]], surfaceKey).compact));
  const extra = buildSdJwt({}, [['unused', 'claim']], surfaceKey).disclosures[0];
  await assert.rejects(() => verify(checkoutMandate(jwt) + extra + '~'));
});

test('incomplete delegation evidence and invalid constraint values fail closed', async () => {
  const jwt = checkoutJwt();
  const holder = ecKey('known-holder');
  const t = Math.floor(Date.now() / 1000);
  for (const constraint of [
    { type: 'payment.amount_range', max: '120', currency: 'USD' },
    { type: 'payment.execution_date', not_after: 'not a date' },
    { type: 'checkout.line_items', items: [] },
  ]) {
    const open = buildSdJwt({ exp: t + 600, vct: 'mandate.checkout.open.1', cnf: { jwk: publicOf(holder) } },
      [['constraints', [constraint]]], surfaceKey);
    for (const presentation of [open.compact, open.issuer + '~']) {
      const closed = buildSdJwt({ iat: t, exp: t + 600, sd_hash: sha256b64(presentation) },
        [['vct', 'mandate.checkout.1'], ['checkout_jwt', jwt], ['checkout_hash', sha256b64(jwt)]], holder);
      const bound = withKeyBinding(closed, holder, { aud: merchant.id, nonce: 'buyer' });
      await assert.rejects(() => verifier().verifyCheckoutMandate(bound, {
        checkoutJwt: jwt, expected: { merchantId: merchant.id, total: money(2598, USD) },
        nonce: 'buyer', openMandates: [presentation],
      }), /constraint|undisclosed/);
    }
  }
});

test('receipt verification checks reference, kind, and configured issuer', () => {
  const v = verifier();
  const receipt = v.issueReceipt('payment', { status: 'Success', payment_id: 'p', reference: 'expected' });
  const keys = [publicOf(receiptKey)];
  assert.equal(v.verifyReceipt(receipt, { keys, kind: 'payment', mandateHash: 'expected' }).payment_id, 'p');
  assert.throws(() => v.verifyReceipt(receipt, { keys, kind: 'checkout' }), /payment/i);
  assert.throws(() => verifier({ receiptIssuer: 'some-other-merchant' }).verifyReceipt(receipt, { keys, kind: 'payment' }), /issuer/i);
});

test('a checkout payload has valid positive quantities, a single currency, and exact minor units', () => {
  for (const quantity of [-1, 0, 1.1, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => checkoutPayload({ merchant, items: [{ id: 'x', quantity, unit: money(2, USD) }] }));
  }
  assert.throws(() => checkoutPayload({ merchant, currency: 'EUR', items: [{ id: 'x', quantity: 1, unit: money(2, USD) }] }));
  assert.equal(readCheckoutTotal({ total_price: 0.29, currency: 'USD' }).minor, 29);
});

test('receipt metadata comes from the issuer and the clock, never the caller', () => {
  const v = verifier({ now: () => 1730000000000 });
  const fields = { status: 'Success' as const, reference: 'ok', iat: 100, iss: 'caller', unknown: 'drop' };
  const token = v.issueReceipt('checkout', fields);
  const checked = v.verifyReceipt(token, { keys: [publicOf(receiptKey)], kind: 'checkout' });
  assert.equal(checked.iat, 1730000000);
  assert.equal(checked.iss, merchant.id);
  assert.equal(checked.unknown, undefined);
  const empty = signJwt({ iss: merchant.id, iat: 1730000000, status: 'Success', reference: 'ok', payment_id: '' }, receiptKey);
  assert.throws(() => v.verifyReceipt(empty, { keys: [publicOf(receiptKey)], kind: 'payment' }), /payment_id/);
});
