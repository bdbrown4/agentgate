#!/usr/bin/env node
// ── Payments demo: checkout, paid tool, invariants ─────────────────
//
//   node --experimental-strip-types demo/payments.ts            # all flows
//   node --experimental-strip-types demo/payments.ts checkout   # one flow
//
// Everything is synthetic: a local sandbox provider, disposable keys and
// a MemoryStore. No network, no real money. The sandbox provider labels
// its receipts as simulated - they are not settlement.

import { createAgentGateway } from '../sdks/typescript/src/gateway.ts';
import { MemoryStore } from '../sdks/typescript/src/state.ts';
import { OperationJournal } from '../sdks/typescript/src/operations.ts';
import { ToolPolicy } from '../sdks/typescript/src/policy.ts';
import { money, moneyFormat, formatMoney } from '../sdks/typescript/src/payments/money.ts';
import { SpendBudget } from '../sdks/typescript/src/payments/budget.ts';
import { PaymentsEngine } from '../sdks/typescript/src/payments/engine.ts';
import { SandboxMethod } from '../sdks/typescript/src/payments/sandbox.ts';
import { mountPayments, catalogPrice } from '../sdks/typescript/src/payments/surface.ts';
import { SandboxMppMethod, Mpp, mountMpp, parseChallenge, encodeCredential, serializeChallenge } from '../sdks/typescript/src/payments/mpp.ts';
import type { PaymentReceipt } from '../sdks/typescript/src/payments/contracts.ts';

const USD = moneyFormat('USD', 2);
const flow = process.argv[2] ?? 'all';
const line = (label: string, value: unknown) => console.log(`  ${label.padEnd(32)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);

const setup = () => {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  const receipts = new Map<string, PaymentReceipt>();
  const journal = new OperationJournal({ store });
  const gateway = createAgentGateway({
    site: { name: 'Mentor Market', url: 'https://shop.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['payments:read', 'payments:pay'] }] },
    state: store,
  });
  const engine = new PaymentsEngine({
    store, journal, policy: new ToolPolicy([{ effect: 'allow', tool: '*' }]),
    budget: new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perWindow: 5000, windowSeconds: 3600 }] }),
    approvals: gateway.approvals,
    host: { methods: [sandbox], receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) } },
  });
  mountPayments(gateway, { engine, merchant: 'Mentor Market', price: catalogPrice({ widget: money(1299, USD) }, 'widget') });
  const auth = { authorization: 'Bearer ben-key' };
  return { gateway, sandbox, receipts, auth };
};

const checkout = async () => {
  console.log('\n── Checkout: preview, replay, changed terms ──');
  const { gateway, sandbox, receipts, auth } = setup();
  const quote = async (q: number) =>
    (await (await gateway.handle(new Request(`https://shop.example/payments/quote?item=widget&quantity=${q}`, { headers: auth }))).json());
  const pay = async (body: Record<string, unknown>) =>
    (await gateway.handle(new Request('https://shop.example/payments/pay', { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) }))).json();

  const preview = await quote(2);
  line('preview (2 x 12.99)', preview);
  line('no capture from a preview', sandbox.captures);

  const paid = await pay({ item: 'widget', quantity: 2, idempotencyKey: 'demo-1' });
  line('pay', paid.result);
  line('receipt', paid.receipt);
  const replay = await pay({ item: 'widget', quantity: 2, idempotencyKey: 'demo-1' });
  line('same key, same terms', replay.result);
  line('provider captures', sandbox.captures);

  const changed = await quote(3);
  line('changed total (3 x 12.99)', changed.total);
  console.log('  note: a changed total is a new operation - it needs fresh approval, never the old one.');
};

const paidTool = async () => {
  console.log('\n── Paid tool: challenge, proof, receipt, recovery ──');
  const store = new MemoryStore();
  const sandbox = new SandboxMppMethod('demo-secret');
  const mpp = new Mpp({ store, realm: 'shop.example', challengeKey: 'demo-challenge-key', methods: [sandbox], defaultMethod: 'sandbox' });
  const gateway = createAgentGateway({ site: { name: 'Mentor Market', url: 'https://shop.example' }, state: store });
  let deliveries = 0;
  mountMpp(gateway, {
    mpp, store, path: '/paid/forecast', price: money(1, USD), description: 'One forecast',
    async deliver() { deliveries += 1; return new Response(JSON.stringify({ forecast: 'sunny' }), { status: 200, headers: { 'content-type': 'application/json' } }); },
  });
  const call = (headers: Record<string, string> = {}) => gateway.handle(new Request('https://shop.example/paid/forecast', { headers }));

  const challengeRes = await call();
  const header = challengeRes.headers.get('www-authenticate')!;
  line('no credential', `${challengeRes.status} ${challengeRes.headers.get('cache-control')}`);
  line('challenge', header.slice(0, 56) + '...');
  const challenge = parseChallenge(header);
  const credential = encodeCredential({ challenge: serializeChallenge(challenge), payload: sandbox.issue(challenge.id) });

  const paid = await call({ authorization: credential });
  line('with credential', paid.status);
  line('receipt', JSON.parse(Buffer.from(paid.headers.get('payment-receipt')!, 'base64url').toString('utf8')));
  const replay = await call({ authorization: credential });
  line('replay', `${replay.status} same receipt=${replay.headers.get('payment-receipt') === paid.headers.get('payment-receipt')}`);
  line('deliveries', deliveries);

  const wrong = encodeCredential({ challenge: serializeChallenge(challenge), payload: { proof: 'guess' } });
  const refused = await call({ authorization: wrong });
  line('bad proof', `${refused.status} ${(await refused.json()).error}`);
  console.log('  note: the sandbox method is simulated - a local receipt, not settlement.');
};

const failures = async () => {
  console.log('\n── Invariants: exact money and shared budgets ──');
  for (const attempt of [() => money(1.5, USD), () => money(-1, USD)]) {
    try { attempt(); } catch (error) { line('rejected amount', (error as Error).message); }
  }
  const JPY = moneyFormat('JPY', 0);
  line('zero-decimal currency', formatMoney(money(500, JPY)));
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perWindow: 100 }] });
  const first = await budget.reserve({ id: 'r1', principalId: 'ben', operationId: 'op1', amount: money(80, USD) });
  line('reserved 80 of 100', first.id);
  try { await budget.reserve({ id: 'r2', principalId: 'ben', operationId: 'op2', amount: money(30, USD) }); }
  catch (error) { line('second 30 refused', (error as Error).message); }
  await budget.settle(first.id);
  line('settled once', first.id);
  try { await budget.settle(first.id); } catch (error) { line('settle twice', (error as Error).message); }
};

const run = async () => {
  if (flow === 'all' || flow === 'checkout') await checkout();
  if (flow === 'all' || flow === 'tool') await paidTool();
  if (flow === 'all' || flow === 'failures') await failures();
};

run().catch((error) => { console.error(error); process.exit(1); });
