import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { commerceOperations, type UcpCommerce, type UcpCommerceMutation, type UcpCommerceRequest } from '../src/ucp/commerce.ts';
import { createUcpGateway } from '../src/ucp/index.ts';
import { profile } from '../src/ucp/profiles.ts';
import { type OperationInput, UcpError } from '../src/ucp/operations.ts';

const platform = 'https://platform.example/.well-known/ucp';
const key = '8c42e548-2ef7-4210-b576-5bfa993905c8';
const line = { item: { id: 'loaf:1' }, quantity: 2 };
const priced = {
  id: 'line_1', quantity: 2, item: { id: 'loaf:1', title: 'Loaf', price: 500 },
  totals: [{ type: 'subtotal', amount: 1000 }, { type: 'total', amount: 1000 }],
};
const cart = {
  id: 'cart_1', currency: 'USD', line_items: [priced], totals: priced.totals,
  continue_url: 'https://shop.example/cart/review',
};
const checkout = {
  ...cart, id: 'check_1', status: 'ready_for_complete',
  links: [{ type: 'terms_of_service', url: 'https://shop.example/terms' }],
};
const order = { id: 'order_1', permalink_url: 'https://shop.example/orders/1' };
const payment = { instruments: [{ id: 'card1', handler_id: 'wallet', type: 'card', credential: { type: 'token', token: 'sensitive' } }] };
const orderRecord = {
  ...order, checkout_id: checkout.id, currency: 'USD', totals: priced.totals,
  line_items: [{ ...priced, quantity: { total: 2, fulfilled: 2 }, status: 'fulfilled' }],
  fulfillment: { events: [] },
};
const input = (body: Record<string, unknown>, id?: string): OperationInput => ({
  platform, body, id, idempotencyKey: key, signal: new AbortController().signal, transport: 'rest',
  request: new Request('https://shop.example/ucp/carts'), rawBody: new TextEncoder().encode(JSON.stringify(body)),
});
const executeOnce: UcpCommerce['executeOnce'] = (_key, run) => run();
const cartHost: UcpCommerce = { authorize: () => 'alice', executeOnce, cart: { create: () => cart } };
const session = {
  create: () => checkout, get: () => checkout, update: () => checkout,
  complete: () => ({ ...checkout, status: 'completed', order }),
  cancel: () => ({ ...checkout, status: 'canceled' }),
};
const checkoutHost: UcpCommerce = {
  authorize: () => 'alice', executeOnce, approveCompletion: () => true, checkout: session,
};
function operation(config: UcpCommerce, name: string) {
  const found = commerceOperations(config).find(op => op.name === name);
  assert.ok(found);
  return found;
}

test('UCP snapshots retain plain JSON semantics when the host clones into another realm', async t => {
  // A host may expose its own structuredClone to a VM (for example, a test runner).
  const parse = runInNewContext('JSON.parse') as typeof JSON.parse;
  t.mock.method(globalThis, 'structuredClone', (value: unknown) => parse(JSON.stringify(value)));
  assert.notEqual(Object.getPrototypeOf(structuredClone({})), Object.prototype);
  const create = operation(cartHost, 'create_cart');
  assert.deepEqual(await create.run(input({ line_items: [line] })), cart);
  const complete = operation(checkoutHost, 'complete_checkout');
  assert.deepEqual(await complete.run(input({ payment }, checkout.id)), session.complete());
});

test('UCP commerce requires explicit identity, mutation journaling, complete lifecycles and approval', () => {
  assert.throws(() => commerceOperations({} as UcpCommerce), /authorize/);
  assert.throws(() => commerceOperations({ authorize: () => null }), /resource/);
  assert.throws(() => commerceOperations({ ...cartHost, executeOnce: undefined }), /executeOnce/);
  assert.throws(() => commerceOperations({ ...checkoutHost, approveCompletion: undefined }), /approveCompletion/);
  assert.throws(() => commerceOperations({ ...cartHost, cart: {
    create: () => cart, update: () => cart,
  } } as unknown as UcpCommerce), /get_cart/);
  assert.deepEqual(commerceOperations(cartHost).map(op => op.name), ['create_cart']);
});

test('UCP cart handoff requires public HTTPS, valid prices, line items and a single grand total', async () => {
  const args = input({ line_items: [line] });
  assert.deepEqual(await operation(cartHost, 'create_cart').run(args), cart);
  for (const invalid of [
    { continue_url: undefined }, { continue_url: 'javascript:alert(1)' }, { continue_url: 'https://user:pass@x.example' },
    { continue_url: 'https://shop.example.other.example/cart' }, { continue_url: 'https://shop.example:8443/' },
    { continue_url: 'https://@shop.example/' }, { continue_url: 'https:///shop.example/cart' },
    { continue_url: 'https://shop.example/cart%xx' }, { continue_url: 'https://shop.example/cart\n' },
    { continue_url: 'https://shop.example/cart\\next' }, { continue_url: 'https://shop.example/a b' },
    { messages: [{ imageUrl: 'https://user@img.example/photo' }] },
    { id: '' }, { currency: 'usd' }, { totals: [] }, { totals: [{ type: 'total', amount: -1 }] },
    { totals: [...cart.totals, cart.totals[1]] }, { line_items: [line] },
    { line_items: [{ ...priced, item: { ...priced.item, price: 10.5 } }] }, { ucp: {} },
    { expires_at: 'not a date' }, { messages: [{ credential: { token: 'secret' } }] },
  ]) {
    const host = { ...cartHost, cart: { create: () => ({ ...cart, ...invalid }) } };
    await assert.rejects(operation(host, 'create_cart').run(args), /Invalid merchant/);
  }
});

test('UCP merchant hooks retain their registered implementation and receiver through checkout', async () => {
  const calls: string[] = [];
  const merchant = {
    ...session,
    get() { assert.equal(this, merchant); calls.push('read'); return checkout; },
    complete() { assert.equal(this, merchant); calls.push('commit'); return session.complete(); },
  };
  const host: UcpCommerce = {
    checkout: merchant,
    authorize() { assert.equal(this, host); calls.push('authorize'); return 'alice'; },
    approveCompletion() { assert.equal(this, host); calls.push('approve'); return true; },
    executeOnce(info, run) {
      assert.equal(this, host);
      assert.ok(Object.isFrozen(info));
      calls.push('journal');
      return run();
    },
  };
  const complete = operation(host, 'complete_checkout');
  const replaced = () => assert.fail('Used a replacement hook');
  host.authorize = host.approveCompletion = host.executeOnce = replaced;
  merchant.get = merchant.complete = replaced;
  assert.deepEqual(await complete.run(input({ payment }, checkout.id)), session.complete());
  assert.deepEqual(calls, ['authorize', 'journal', 'read', 'approve', 'commit']);
});

test('UCP authorization cannot alter the operation, identity, signed request or journal binding', async () => {
  const changes: Array<(ctx: UcpCommerceRequest) => void> = [
    ctx => { ctx.operation = 'cancel_checkout'; },
    ctx => { ctx.id = 'other'; },
    ctx => { ctx.platform = 'other'; },
    ctx => { ctx.idempotencyKey = 'other'; },
    ctx => { ctx.transport = 'mcp'; },
    ctx => { ctx.request.headers.set('authorization', 'other'); },
    ctx => { ctx.rawBody.fill(0); },
    ctx => { (ctx.body.payment as typeof payment).instruments[0].handler_id = 'other'; },
  ];
  const original = input({ payment: structuredClone(payment) }, checkout.id);
  for (const change of changes) {
    const complete = operation({
      ...checkoutHost,
      authorize(ctx) { change(ctx); return 'alice'; },
      executeOnce() { assert.fail('Journal reached with modified input'); },
    }, 'complete_checkout');
    await assert.rejects(complete.run(original), { code: 'forbidden' });
  }
  assert.deepEqual(original.body, { payment });
  assert.equal(original.request.headers.has('authorization'), false);
  assert.deepEqual(original.rawBody, input({ payment }).rawBody);
});

test('UCP binds buyer approval to the unmodified principal, operation, checkout terms and exact payment', async () => {
  const changes: Array<(ctx: UcpCommerceMutation, terms: Record<string, unknown>) => void> = [
    ctx => { ctx.principal = 'other'; },
    ctx => { ctx.operation = 'get_checkout'; },
    ctx => { ctx.id = 'other'; },
    ctx => { ctx.idempotencyKey = 'other'; },
    ctx => { ctx.request.headers.set('x-buyer', 'other'); },
    ctx => { ctx.rawBody.fill(0); },
    ctx => { (ctx.body.payment as typeof payment).instruments[0].credential.token = 'other'; },
    (_, terms) => { (terms.totals as typeof checkout.totals)[1].amount = 0; },
  ];
  for (const change of changes) {
    const complete = operation({
      ...checkoutHost,
      approveCompletion(ctx, terms) { change(ctx, terms); return true; },
      checkout: { ...session, complete() { assert.fail('Committed with changed approval'); } },
    }, 'complete_checkout');
    await assert.rejects(complete.run(input({ payment: structuredClone(payment) }, checkout.id)), { code: 'approval_required' });
  }
});

test('UCP isolates retained references during journal waits and current checkout reads', async () => {
  let retained: UcpCommerceRequest;
  const args = input({ payment: structuredClone(payment) }, checkout.id);
  const complete = operation({
    ...checkoutHost,
    authorize(ctx) { retained = ctx; return 'alice'; },
    executeOnce(info, run) {
      args.id = 'other';
      args.body.payment = {};
      retained.body.payment = {};
      retained.rawBody.fill(0);
      assert.equal(info.id, checkout.id);
      return run();
    },
    checkout: {
      ...session,
      get(ctx) {
        ctx.rawBody.fill(0);
        ctx.request.headers.set('x-buyer', 'other');
        return checkout;
      },
      complete(ctx) {
        assert.deepEqual(ctx.body, { payment });
        assert.deepEqual(ctx.rawBody, input({ payment }).rawBody);
        assert.equal(ctx.request.headers.has('x-buyer'), false);
        assert.equal(ctx.id, checkout.id);
        return session.complete();
      },
    },
  }, 'complete_checkout');
  assert.deepEqual(await complete.run(args), session.complete());
});

test('UCP closes the journal write callback after replay and checks cancellation before consent', async () => {
  let deferred!: () => Promise<unknown>;
  const replay = operation({
    ...checkoutHost,
    async executeOnce(_, run) { deferred = run; return session.complete(); },
    approveCompletion() { assert.fail('Replay requested a second approval'); },
  }, 'complete_checkout');
  const args = input({ payment }, checkout.id);
  assert.deepEqual(await replay.run(args), session.complete());
  await assert.rejects(deferred(), /journal invocation closed/);

  const controller = new AbortController();
  const canceled = operation({
    ...checkoutHost,
    checkout: { ...session, get() { controller.abort(); return checkout; } },
    approveCompletion() { assert.fail('Canceled request reached approval'); },
  }, 'complete_checkout');
  await assert.rejects(canceled.run({ ...args, signal: controller.signal }), { name: 'AbortError' });
});

test('UCP validates checkout transitions before journaling and on replay', async () => {
  for (const status of ['completed', 'complete_in_progress', 'requires_escalation']) {
    const expected = { ...checkout, status, ...(status === 'completed' && { order }) };
    const complete = operation({ ...checkoutHost, checkout: { ...session, complete: () => expected } }, 'complete_checkout');
    assert.deepEqual(await complete.run(input({ payment }, checkout.id)), expected);
  }
  for (const [name, args, response] of [
    ['cancel_checkout', input({}, checkout.id), session.complete()],
    ['complete_checkout', input({ payment }, checkout.id), session.cancel()],
    ['complete_checkout', input({ payment }, checkout.id), checkout],
    ['complete_checkout', input({ payment }, checkout.id), { ...checkout, status: 'requires_escalation', continue_url: undefined }],
    ['create_checkout', input({ line_items: [line] }), session.complete()],
    ['update_checkout', input({ line_items: [line] }, checkout.id), session.complete()],
  ] as const) {
    const invalid = () => response;
    const host: UcpCommerce = {
      ...checkoutHost, checkout: { ...session, create: invalid, update: invalid, complete: invalid, cancel: invalid },
      async executeOnce(_, run) { await run(); assert.fail('Journal received invalid result'); },
    };
    await assert.rejects(operation(host, name).run(args), /Invalid merchant/);
    await assert.rejects(operation({ ...checkoutHost, executeOnce: async () => response }, name).run(args), /Invalid merchant/);
  }
});

test('UCP permits negotiated public payment references and refuses credentials, aliases and unnegotiated handlers', async () => {
  const card = { id: 'card1', type: 'card', handler_id: 'wallet', selected: true, display: { last_digits: '1234' } };
  const result = (instrument: Record<string, unknown>) => ({ ...checkout, payment: { instruments: [instrument] } });
  const read = (instrument: Record<string, unknown>) =>
    operation({ ...checkoutHost, checkout: { ...session, get: () => result(instrument) } }, 'get_checkout');
  const args = { ...input({}, checkout.id), paymentHandlerIds: new Set(['wallet']) };
  assert.deepEqual(await read(card).run(args), result(card));
  await assert.rejects(read(card).run(input({}, checkout.id)), /Invalid merchant/);
  for (const invalid of [
    { handler_id: 'other' }, { type: '' }, { id: undefined }, { number: 'private' },
    { credential: { type: 'token' } }, { display: { card: { number: 'private' } } },
    ...['cardNumber', 'client_secret', 'payment-token', 'cvv2', 'authorization', 'accessToken', 'credentials']
      .map(name => ({ display: { nested: [{ [name]: 'private' }] } })),
  ]) {
    await assert.rejects(read({ ...card, ...invalid }).run(args), /Invalid merchant/);
  }
  const response = { ...result({ ...card, handler_id: 'other' }), status: 'completed', order };
  const completeArgs = { ...args, ...input({ payment }, checkout.id) };
  const complete = operation({
    ...checkoutHost, checkout: { ...session, complete: () => response },
    async executeOnce(_, run) { await run(); assert.fail('Journal received unnegotiated handler'); },
  }, 'complete_checkout');
  await assert.rejects(complete.run(completeArgs), /Invalid merchant/);
  const replay = operation({ ...checkoutHost, executeOnce: async () => response }, 'complete_checkout');
  await assert.rejects(replay.run(completeArgs), /Invalid merchant/);
});

test('UCP refuses client-supplied prices, IDs, non-each units, status and payment in a cart', async () => {
  let calls = 0;
  const create = operation({ ...cartHost, cart: { create() { calls++; return cart; } } }, 'create_cart');
  for (const fields of [
    { line_items: [line], totals: priced.totals }, { id: cart.id }, { payment }, { currency: 'USD' },
    { status: 'completed' }, { line_items: [{ ...line, item: { ...line.item, price: 1 } }] },
    { line_items: [{ ...line, id: 'x' }] }, { line_items: [{ ...line, quantity: 0 }] },
    { line_items: [{ ...line, quantity: 1.5 }] }, { line_items: [{ ...line, quantity: Number.MAX_SAFE_INTEGER + 1 }] },
    { line_items: [{ ...line, item: { ...line.item, quantity_unit: { unit: 'KGM' } } }] },
  ]) {
    await assert.rejects(create.run(input({ line_items: [line], ...fields })), { code: 'invalid_request' });
  }
  await assert.rejects(create.run({ ...input({ line_items: [line] }), idempotencyKey: undefined }), { status: 400 });
  assert.equal(calls, 0);
});

test('UCP authenticated cart CRUD matches the official paths and protects resource ownership', async () => {
  const operations = commerceOperations({
    ...cartHost, authorize: ({ id }) => id && id !== cart.id ? null : 'alice',
    cart: {
      create: () => cart, get: () => cart, update: ({ principal }) => {
        assert.equal(principal, 'alice');
        return cart;
      }, cancel: () => cart,
    },
  });
  assert.deepEqual(operations.map(op => [op.method, op.path, op.body]), [
    ['POST', '/carts', 'cart'], ['GET', '/carts/{id}', undefined], ['PUT', '/carts/{id}', 'cart'],
    ['POST', '/carts/{id}/cancel', undefined],
  ]);
  for (const op of operations.slice(1)) {
    const request = input(op.body ? { line_items: [{ ...line, id: 'line_1' }] } : {}, cart.id);
    assert.deepEqual(await op.run(request), cart);
    await assert.rejects(op.run({ ...request, id: 'another' }), { status: 403 });
  }
});

test('UCP cart conversion uses the owned stored cart and ignores overlapping caller fields', async () => {
  const create = operation({
    ...checkoutHost, cart: cartHost.cart,
    authorize: ({ body }) => body.cart_id === cart.id ? 'alice' : null,
    checkout: { ...session, create({ body }) {
      assert.deepEqual(body, { cart_id: cart.id });
      return checkout;
    } },
  }, 'create_checkout');
  assert.deepEqual(await create.run(input({
    cart_id: cart.id, buyer: { email: 'buyer@example.org' }, line_items: [line], context: { currency: 'EUR' },
  })), checkout);
  await assert.rejects(create.run(input({ cart_id: 'other' })), { status: 403 });
  await assert.rejects(operation(checkoutHost, 'create_checkout').run(input({ cart_id: cart.id })), { status: 400 });
});

test('UCP completion requires current approved terms, shields replay keys and reauthorizes each retry', async () => {
  let approved = 0;
  let completed = 0;
  let principal: string | null = 'alice';
  const saved = new Map<string, { fingerprint: string; result: Promise<Record<string, unknown>> }>();
  const complete = operation({
    authorize: () => principal,
    async executeOnce(info, run) {
      assert.equal(JSON.stringify(info).includes('sensitive'), false);
      assert.equal(info.id, checkout.id);
      assert.equal(info.operation, 'complete_checkout');
      const id = JSON.stringify([info.platform, info.principal, info.idempotencyKey]);
      const prior = saved.get(id);
      if (prior) {
        if (prior.fingerprint !== info.fingerprint) throw new UcpError(409, 'conflict', 'Key conflict.');
        return prior.result;
      }
      const result = run();
      saved.set(id, { fingerprint: info.fingerprint, result });
      assert.equal(run(), result);
      return result;
    },
    checkout: {
      ...session, complete({ body, approvedCheckout }) {
        assert.deepEqual(approvedCheckout, checkout);
        assert.deepEqual(body, { payment });
        completed++;
        return session.complete();
      },
    },
    approveCompletion(ctx, current) {
      approved++;
      assert.equal(ctx.principal, 'alice');
      assert.deepEqual(current, checkout);
      return true;
    },
  }, 'complete_checkout');
  const args = input({ payment, cart_id: 'ignored' }, checkout.id);
  const responses = await Promise.all([complete.run(args), complete.run({ ...args, transport: 'mcp' })]);
  assert.deepEqual(responses, [session.complete(), session.complete()]);
  await assert.rejects(complete.run(input({ payment, attribution: {} }, checkout.id)), { status: 409 });
  principal = null;
  await assert.rejects(complete.run(args), { status: 403 });
  assert.equal(approved, 1);
  assert.equal(completed, 1);
});

test('UCP completion refuses expired, unready, unapproved or malformed sessions', async () => {
  let completed = 0;
  const host = { ...session, complete() { completed++; return session.complete(); } };
  const args = input({ payment }, checkout.id);
  for (const invalid of [
    { status: 'complete_in_progress' }, { status: 'incomplete' }, { status: 'canceled' }, { status: 'completed', order },
    { expires_at: '2001-01-01T00:00:00Z' },
  ]) {
    const complete = operation({ ...checkoutHost, checkout: { ...host, get: () => ({ ...checkout, ...invalid }) } }, 'complete_checkout');
    await assert.rejects(complete.run(args), { status: 409 });
  }
  const operationDenied = operation({ ...checkoutHost, checkout: host, approveCompletion: () => false }, 'complete_checkout');
  await assert.rejects(operationDenied.run(args), { code: 'approval_required' });
  for (const fields of [{}, { payment: {} }, { payment, line_items: [line] }, { payment, status: 'completed' },
    { payment: { instruments: [{ handler_id: 'wallet', type: 'card' }] } },
    { payment: { instruments: [{ ...payment.instruments[0], credential: {} }] } },
    { payment: { instruments: [{ ...payment.instruments[0], selected: 'true' }] } },
  ]) {
    await assert.rejects(operationDenied.run(input(fields, checkout.id)), { status: 400 });
  }
  assert.equal(completed, 0);
});

test('UCP order reads require ownership, correct ID and order-specific fields, without a mutation store', async () => {
  const config: UcpCommerce = { authorize: () => 'alice', order: { get: () => orderRecord } };
  const read = operation(config, 'get_order');
  assert.equal(read.method, 'GET');
  assert.equal(read.path, '/orders/{id}');
  assert.deepEqual(await read.run(input({}, order.id)), orderRecord);
  await assert.rejects(read.run(input({}, 'wrong_id')), /Invalid merchant/);
  await assert.rejects(operation({ ...config, authorize: () => null }, 'get_order').run(input({}, order.id)), { status: 403 });
  await assert.rejects(operation({ ...config, order: { get: () => order } }, 'get_order').run(input({}, order.id)), /Invalid merchant/);
});

test('UCP REST and MCP share verified cart creation, replay, checkout approval and protected order reads', async () => {
  const site = 'https://shop.example';
  const observed: string[] = [];
  const keys = new Map<string, Promise<Record<string, unknown>>>();
  let writes = 0;
  const wallet = { id: 'wallet', version: '2026-08-25', spec: 'https://pay.example/spec', schema: 'https://pay.example/schema' };
  const savedCard = { id: 'saved', type: 'card', handler_id: wallet.id, display: { last_digits: '1234' } };
  const peer = profile(['cart', 'checkout', 'order']);
  peer.ucp.payment_handlers = { 'example.pay': [{ ...wallet, id: 'peer' }] };
  const service = createUcpGateway({
    site, platforms: { [platform]: peer }, paymentHandlers: { 'example.pay': [wallet] },
    mcpAuth: { keys: [{ key: 'test', name: 'test' }] },
    commerce: {
      ...checkoutHost, approveCompletion: () => false,
      authorize({ transport, request, rawBody, operation, id }) {
        if (request.headers.get('authorization') !== 'Bearer test') return null;
        if (operation === 'get_order' && id !== order.id) return null;
        if (operation === 'create_cart') {
          const payload = JSON.parse(new TextDecoder().decode(rawBody));
          assert.deepEqual(transport === 'rest' ? payload : payload.params.arguments.cart, { line_items: [line] });
        }
        observed.push(transport + '/' + operation);
        return 'alice';
      },
      executeOnce(info, run) {
        if (!keys.has(info.fingerprint)) keys.set(info.fingerprint, run());
        return keys.get(info.fingerprint)!;
      },
      cart: { create() { writes++; return cart; } },
      checkout: { ...session, get: () => ({ ...checkout, payment: { instruments: [savedCard] } }) },
      order: { get: () => orderRecord },
    },
  });
  function send(path: string, body?: unknown, authorization = 'Bearer test') {
    return service.handle(new Request(site + '/ucp/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization, 'ucp-agent': 'profile="' + platform + '"', 'request-id': crypto.randomUUID(),
        'idempotency-key': key, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
      body: body ? JSON.stringify(body) : undefined,
    }));
  }
  const payload = { line_items: [line] };
  const created = await send('carts', payload);
  assert.equal(created.status, 201);
  const result = await created.json();
  assert.equal(result.continue_url, cart.continue_url);
  const replay = await send('mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'create_cart', arguments: { meta: { 'ucp-agent': { profile: platform }, 'idempotency-key': key }, cart: payload },
    },
  });
  const response = await replay.json();
  assert.deepEqual(response.result?.structuredContent, result, JSON.stringify(response));
  assert.equal(writes, 1);
  assert.deepEqual(observed, ['rest/create_cart', 'mcp/create_cart']);
  assert.equal((await send('carts', payload, '')).status, 403);
  assert.equal((await send('orders/unowned')).status, 403);
  assert.equal((await (await send('orders/' + order.id)).json()).id, order.id);
  const current = await send('checkout-sessions/' + checkout.id);
  assert.equal(current.status, 200);
  assert.deepEqual((await current.json()).payment.instruments, [savedCard]);
  savedCard.handler_id = 'peer';
  const invalid = await send('checkout-sessions/' + checkout.id);
  assert.equal(invalid.status, 500);
  assert.equal((await invalid.text()).includes('last_digits'), false);
  savedCard.handler_id = wallet.id;
  const untrusted = await send('checkout-sessions/' + checkout.id + '/complete',
    { payment: { instruments: [{ id: 'card1', handler_id: 'peer', type: 'card' }] } });
  assert.equal(untrusted.status, 400);
  assert.equal((await untrusted.json()).messages[0].code, 'payment_handler_unsupported');
  const denied = await send('checkout-sessions/' + checkout.id + '/complete', { payment });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).messages[0].code, 'approval_required');
});

test('HTTP handoff and escalation stay on the exact configured loopback origin', async () => {
  for (const origin of ['http://localhost:4001', 'http://127.0.0.1:8080', 'http://[::1]']) {
    const args = { ...input({ line_items: [line] }), request: new Request(origin + '/ucp/carts') };
    const link = origin + '/review';
    const allow = operation({ ...cartHost, cart: { create: () => ({ ...cart, continue_url: link }) } }, 'create_cart');
    assert.equal((await allow.run(args)).continue_url, link);
    const escalate = operation({ ...checkoutHost, checkout: { ...session, create: () => ({
      ...checkout, status: 'requires_escalation', continue_url: link,
    }) } }, 'create_checkout');
    assert.equal((await escalate.run(args)).continue_url, link);
    for (const patch of [{ continue_url: 'http://localhost:4002/review' },
      { continue_url: 'http://wrong.example/review' }, { continue_url: link, messages: [{ imageUrl: link }] }]) {
      const deny = operation({ ...cartHost, cart: { create: () => ({ ...cart, ...patch }) } }, 'create_cart');
      await assert.rejects(deny.run(args));
    }
  }
});
