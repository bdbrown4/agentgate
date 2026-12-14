// ── Anonymity × payments: receipts never cross visitors ──────────────
// A receipt is proof of payment and belongs to its owner. Two anonymous
// visitors must never be able to read each other's receipts, while the same
// visitor returning within its transport session reclaims its own.
// End-to-end: real authenticate(), OperationJournal, engine and receipt store.

import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticate } from '../src/middleware.ts';
import { MemoryStore } from '../src/state.ts';
import { OperationJournal } from '../src/operations.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';
import type { Principal } from '../src/types.ts';

const USD = moneyFormat('USD', 2);

const visitor = async (sessionId?: string): Promise<Principal> => {
  const headers = sessionId ? { 'mcp-session-id': sessionId } : undefined;
  const outcome = await authenticate(new Request('https://gw.example/mcp', { headers }), undefined);
  assert.ok('principal' in outcome, 'an open gateway admits anonymous callers');
  return outcome.principal;
};

const setup = () => {
  const store = new MemoryStore();
  const receipts = new Map<string, PaymentReceipt>();
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    host: {
      methods: [new SandboxMethod()],
      receipts: {
        save: async (receipt) => { receipts.set(receipt.operationId, receipt); },
        get: async (id) => receipts.get(id),
      },
    },
  });
  return { engine, receipts };
};

const pay = (engine: PaymentsEngine, principal: Principal) =>
  engine.pay({
    principal,
    action: 'tool:widget',
    merchant: 'Mentor Kitchen Supply',
    items: [{ id: 'widget', quantity: 1, unit: money(1299, USD) }],
    total: money(1299, USD),
    idempotencyKey: 'order-1',
    tool: 'widget',
  });

test('ANON-PAY: two anonymous visitors never share a payment receipt', async () => {
  const { engine, receipts } = setup();
  const first = await pay(engine, await visitor('session-a'));
  assert.equal(first.result, 'paid');
  // Same tool, same arguments, same idempotency key - but a different visitor.
  const second = await pay(engine, await visitor('session-b'));
  assert.equal(second.result, 'paid', "another visitor is never served the first visitor's payment");
  assert.notEqual(second.receipt.operationId, first.receipt.operationId);
  assert.equal(receipts.size, 2, 'each visitor has its own capture');
  // The same visitor returning within its transport session reclaims its own.
  const again = await pay(engine, await visitor('session-a'));
  assert.equal(again.result, 'already-paid');
  assert.equal(again.receipt.operationId, first.receipt.operationId);
  assert.equal(receipts.size, 2, 'reclaiming performs no new capture');
});
