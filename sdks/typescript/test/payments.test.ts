// ── Payments (P0): contracts, invariants and the engine ─────────────
// Acceptance cases first, then the happy paths - all against the real
// OperationJournal, ApprovalGate, ToolPolicy and StateStore.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/state.ts';
import { ApprovalGate } from '../src/approval.ts';
import { OperationJournal } from '../src/operations.ts';
import { ToolPolicy } from '../src/policy.ts';
import { SpendBudget, BudgetExceededError } from '../src/payments/budget.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import {
  addMoney, assertMoney, formatMoney, money, moneyFormat, parseMoney,
  actionsFromScopes, requirePaymentScope, SPENDING_ACTIONS, moneyToJSON,
} from '../src/payments/money.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';
import type { Principal } from '../src/types.ts';

const USD = moneyFormat('USD', 2);
const ben: Principal = { id: 'ben', name: 'ben', scopes: ['payments:read', 'payments:pay'], anonymous: false };

const makeEngine = (options: {
  sandbox?: SandboxMethod;
  budget?: SpendBudget;
  policy?: ToolPolicy;
  withApprovals?: boolean;
  store?: MemoryStore;
} = {}) => {
  const store = options.store ?? new MemoryStore();
  const sandbox = options.sandbox ?? new SandboxMethod();
  const receipts = new Map<string, PaymentReceipt>();
  const journal = new OperationJournal({ store });
  const engine = new PaymentsEngine({
    store,
    journal,
    host: {
      methods: [sandbox],
      receipts: {
        save: async (receipt) => { receipts.set(receipt.operationId, receipt); },
        get: async (id) => receipts.get(id),
      },
    },
    budget: options.budget,
    policy: options.policy,
  });
  return { engine, sandbox, store, journal, receipts };
};

const pay = (engine: PaymentsEngine, overrides: Partial<Parameters<PaymentsEngine['pay']>[0]> = {}) =>
  engine.pay({
    principal: ben,
    action: 'tool:widget',
    merchant: 'Mentor Kitchen Supply',
    items: [{ id: 'widget', quantity: 1, unit: money(1299, USD) }],
    total: money(1299, USD),
    idempotencyKey: 'order-1',
    tool: 'widget',
    ...overrides,
  });

// ── Money ───────────────────────────────────────────────────────────

test('money is exact: no floats, no assumed cents', () => {
  assert.equal(parseMoney('25.98', USD).minor, 2598);
  assert.equal(formatMoney(parseMoney('25.98', USD)), '25.98 USD');
  // Zero-decimal (JPY), three-decimal (KWD) and 6-decimal asset scales.
  assert.equal(parseMoney('500', moneyFormat('JPY', 0)).minor, 500);
  assert.equal(parseMoney('1.234', moneyFormat('KWD', 3)).minor, 1234);
  assert.equal(parseMoney('0.000001', moneyFormat('USDC', 6, 'eip155:8453')).minor, 1);
  assert.equal(formatMoney(money(1, moneyFormat('USDC', 6, 'eip155:8453'))), '0.000001 USDC (eip155:8453)');
  // 0.1 + 0.2 stays exact.
  assert.equal(addMoney(money(10, USD), money(20, USD)).minor, 30);
});

test('money rejects malformed, negative, ambiguous and mixed amounts', () => {
  assert.throws(() => money(-1, USD), /negative/);
  assert.throws(() => money(1.5, USD), /integer/);
  assert.throws(() => parseMoney('1.999', USD), /decimals/);
  assert.throws(() => parseMoney('12,99', USD), /Malformed/);
  assert.throws(() => addMoney(money(1, USD), money(1, moneyFormat('EUR', 2))), /must match/);
  // Same code but different scale is a different currency, never summed.
  assert.throws(() => addMoney(money(1, USD), money(1, moneyFormat('USD', 4))), /must match/);
  assert.throws(() => assertMoney({ minor: 100, format: { code: 'usd', decimals: 2 } }), /code/);
  assert.throws(() => assertMoney({ minor: 100, format: { code: 'USD', decimals: 2 } }, { maxMinor: 50 }), /maximum/);
});

test('a read or quote grant never confers spending authority', () => {
  assert.throws(() => requirePaymentScope(['payments:read'], 'pay'), /payments:pay/);
  assert.throws(() => requirePaymentScope(['payments:quote'], 'capture'), /payments:capture/);
  assert.doesNotThrow(() => requirePaymentScope(['payments:read'], 'quote')); // a quote is a read of a price
  assert.doesNotThrow(() => requirePaymentScope(['payments:pay'], 'pay'));
  assert.ok(SPENDING_ACTIONS.has('authorize') && SPENDING_ACTIONS.has('refund') && !SPENDING_ACTIONS.has('quote'));
  assert.deepEqual([...actionsFromScopes(['payments:read'])].sort(), ['quote', 'read']);
});

// ── Engine ─────────────────────────────────────────────────────────

test('a payment dispatches once and returns a receipt', async () => {
  const { engine, sandbox } = makeEngine();
  const outcome = await pay(engine);
  assert.equal(outcome.result, 'paid');
  if (outcome.result !== 'paid') return;
  assert.equal(outcome.receipt.status, 'captured');
  assert.equal(outcome.receipt.total.minor, 1299);
  assert.equal(outcome.receipt.payee, 'Mentor Kitchen Supply');
  assert.ok(outcome.receipt.supportReference);
  assert.equal(sandbox.captures, 1);
});

test('the same idempotency key and terms never pays twice', async () => {
  const { engine, sandbox } = makeEngine();
  assert.equal((await pay(engine)).result, 'paid');
  const again = await pay(engine);
  assert.equal(again.result, 'already-paid');
  assert.equal(sandbox.dispatches.length, 1);
  assert.equal(sandbox.captures, 1);
});

test('the same idempotency key with CHANGED terms fails', async () => {
  const { engine, sandbox } = makeEngine();
  assert.equal((await pay(engine)).result, 'paid');
  const changed = await pay(engine, { total: money(2598, USD), items: [{ id: 'widget', quantity: 2, unit: money(1299, USD) }] });
  assert.equal(changed.result, 'declined');
  assert.match(changed.result === 'declined' ? changed.note : '', /different terms/);
  assert.equal(sandbox.dispatches.length, 1);
});

test('a denied policy stops the payment before any dispatch', async () => {
  const { engine, sandbox } = makeEngine({ policy: new ToolPolicy([{ effect: 'deny', tool: 'widget' }]) });
  const outcome = await pay(engine);
  assert.equal(outcome.result, 'declined');
  assert.equal(sandbox.dispatches.length, 0);
});

test('a paused policy stops new spending', async () => {
  const policy = new ToolPolicy([{ effect: 'allow', tool: 'widget' }]);
  policy.pause();
  const { engine, sandbox } = makeEngine({ policy });
  assert.equal((await pay(engine)).result, 'declined');
  assert.equal(sandbox.dispatches.length, 0);
});

test('a dropped response is unknown, then reconciled - never double-charged', async () => {
  const sandbox = new SandboxMethod({ behaviors: ['commit-then-drop'] });
  const { engine } = makeEngine({ sandbox });
  const first = await pay(engine);
  assert.equal(first.result, 'needs-reconcile');
  assert.equal(sandbox.captures, 1, 'the provider did commit');
  // A retry under the same key must NOT dispatch again while unknown.
  const retry = await pay(engine);
  assert.equal(retry.result, 'needs-reconcile');
  assert.equal(sandbox.dispatches.length, 1);
  // Reconcile reads the provider's authoritative truth.
  const reconciled = await engine.reconcile((first as { operationId: string }).operationId);
  assert.equal(reconciled.result, 'succeeded');
  assert.equal(reconciled.receipt?.status, 'captured');
  assert.equal(sandbox.captures, 1);
  // Afterwards the same key returns already-paid.
  const after = await pay(engine);
  assert.equal(after.result, 'already-paid');
});

test('a definitive failure releases the budget exactly once', async () => {
  const sandbox = new SandboxMethod({ behaviors: ['fail-before'] });
  const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perWindow: 10000, windowSeconds: 3600 }] });
  const { engine } = makeEngine({ sandbox, budget });
  const outcome = await pay(engine);
  assert.equal(outcome.result, 'failed');
  assert.equal(await budget.windowTotal('USD'), 0, 'the hold was released');
  assert.equal(sandbox.captures, 0);
});

// ── Budget ─────────────────────────────────────────────────────────

test('spend limits reject misspelled or malformed fields before accepting any work', () => {
  const valid = { currency: 'USD', decimals: 2 };
  const make = (limits: unknown) => new SpendBudget({ store: new MemoryStore(), limits: JSON.parse(JSON.stringify(limits)) });
  for (const field of [
    { per_window: 50 }, { peroperation: 3 }, { windowSeconds: null }, { windowSeconds: 0 },
    { perOperation: null }, { perWindow: null }, { perWindow: -1 }, { perOperation: 1.5 },
    { currency: 'usd' }, { currency: ['USD'] }, { decimals: '2' }, { decimals: 19 },
  ]) assert.throws(() => make([{ ...valid, ...field }]), JSON.stringify(field));
  assert.throws(() => make([valid, valid]), /duplicate/);
  assert.throws(() => make([null]));
  assert.doesNotThrow(() => make([{ ...valid, perWindow: 0, perOperation: 0 }]));
  assert.doesNotThrow(() => make([valid]));
});

test('a concurrent pair cannot overspend a shared cap', async () => {
  const store = new MemoryStore();
  const limit = { currency: 'USD', decimals: 2, perWindow: 1500, windowSeconds: 3600 };
  const a = new SpendBudget({ store, limits: [limit] });
  const b = new SpendBudget({ store, limits: [limit] });
  const results = await Promise.allSettled([
    a.reserve({ id: 'a:1', principalId: 'ben', operationId: 'a', amount: money(1000, USD) }),
    b.reserve({ id: 'b:1', principalId: 'ben', operationId: 'b', amount: money(1000, USD) }),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  assert.equal(fulfilled.length, 1, 'exactly one reservation fits under 1500');
  assert.ok(results.some((r) => r.status === 'rejected' && (r.reason as Error).name === 'BudgetExceededError'));
});

test('reservations settle and release exactly once', async () => {
  const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perOperation: 5000 }] });
  const first = await budget.reserve({ id: 'r1', principalId: 'ben', operationId: 'op1', amount: money(1299, USD) });
  await budget.settle(first.id);
  await assert.rejects(() => budget.settle(first.id), /settled/);
  const second = await budget.reserve({ id: 'r2', principalId: 'ben', operationId: 'op2', amount: money(1299, USD) });
  await budget.release(second.id);
  await assert.rejects(() => budget.release(second.id));
  await assert.rejects(
    () => budget.reserve({ id: 'r3', principalId: 'ben', operationId: 'op3', amount: money(6000, USD) }),
    (error: Error) => error instanceof BudgetExceededError,
  );
});

test('a journal cancellation during a reservation stops dispatch and frees the hold', async () => {
  const store = new MemoryStore();
  const journal = new OperationJournal({ store });
  class CancellingBudget extends SpendBudget {
    override async reserve(input: Parameters<SpendBudget['reserve']>[0]) {
      const hold = await super.reserve(input);
      await journal.cancel(input.operationId, ben);
      return hold;
    }
  }
  const budget = new CancellingBudget({ store, limits: [{ currency: 'USD', decimals: 2, perWindow: 1300 }] });
  const sandbox = new SandboxMethod();
  const engine = new PaymentsEngine({ store, journal, host: { methods: [sandbox] }, budget });
  const result = await pay(engine);
  assert.equal(sandbox.dispatches.length, 0);
  assert.equal(result.result, 'needs-reconcile');
  assert.equal((await journal.get(result.operationId))?.status, 'cancelled');
  assert.equal(await budget.windowTotal('USD'), 0);
});

test('unverified dispatch responses keep the hold and never produce a receipt or a second call', async () => {
  for (const reply of [
    null,
    { ok: true, status: 'captured' },
    { ok: true, status: 'authorized', providerReference: '' },
    { ok: true, status: 'queued', providerReference: 'provider-ref' },
    { ok: 'true', status: 'captured', providerReference: 'provider-ref' },
    { ok: false, definitive: 'false', reason: 'network timeout' },
  ]) {
    let calls = 0;
    // A JavaScript adapter can return values outside the declared union.
    const sandbox = Object.assign(new SandboxMethod(), { dispatch: async () => { calls++; return reply; } });
    const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perWindow: 1300 }] });
    const { engine, receipts } = makeEngine({ sandbox, budget });
    assert.equal((await pay(engine)).result, 'needs-reconcile');
    assert.equal((await pay(engine)).result, 'needs-reconcile');
    assert.equal(calls, 1);
    assert.equal(receipts.size, 0);
    assert.equal(await budget.windowTotal('USD'), 1299);
  }
});

test('malformed payment status cannot resolve uncertainty or overwrite a settled receipt', async () => {
  for (const behavior of ['capture', 'commit-then-drop'] as const) {
    const sandbox = new SandboxMethod({ behaviors: [behavior] });
    const { engine, receipts } = makeEngine({ sandbox });
    const first = await pay(engine);
    assert.ok(first.result === 'paid' || first.result === 'needs-reconcile');
    const id = first.result === 'paid' ? first.receipt.operationId : first.operationId;
    const before = structuredClone(await engine.receipt(id));
    for (const reply of [null, { state: 'processing' }, { state: 'captured', amount: '12.99' }]) {
      Object.assign(sandbox, { status: async () => reply });
      assert.equal((await engine.reconcile(id)).result, 'still-unknown');
      assert.deepEqual(await engine.receipt(id), before);
    }
    assert.equal(receipts.size, before ? 1 : 0);
    assert.equal(sandbox.dispatches.length, 1);
  }
});

test('a transient budget release failure never retries a declined provider call', async () => {
  class BusyBudget extends SpendBudget {
    calls = 0;
    override async release(id: string) {
      if (++this.calls === 1) throw new Error('busy');
      return super.release(id);
    }
  }
  const budget = new BusyBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perWindow: 1300 }] });
  const sandbox = new SandboxMethod({ behaviors: ['fail-before'] });
  const { engine } = makeEngine({ sandbox, budget });
  assert.equal((await pay(engine)).result, 'failed');
  assert.equal(await budget.windowTotal('USD'), 0);
  assert.equal(sandbox.dispatches.length, 1);
});

test('a definitively failed payment never re-dispatches under the same key', async () => {
  const sandbox = new SandboxMethod({ behaviors: ['fail-before'] });
  const { engine } = makeEngine({ sandbox });
  const first = await pay(engine);
  assert.equal(first.result, 'failed');
  assert.equal(first.result === 'failed' && first.definitive, true);
  const second = await pay(engine);
  assert.equal(second.result, 'failed'); // stable, intelligible outcome - not "another worker is processing"
  assert.equal(sandbox.dispatches.length, 1); // no second provider call
});

test('terms survive past the old 24h TTL so an unknown outcome stays reconcilable', async () => {
  let clock = Date.now();
  const store = new MemoryStore({ now: () => clock });
  const sandbox = new SandboxMethod({ behaviors: ['commit-then-drop'] });
  const { engine } = makeEngine({ store, sandbox });
  const first = await pay(engine);
  assert.equal(first.result, 'needs-reconcile');
  clock += 25 * 60 * 60 * 1000; // 25 hours later
  const reconciled = await engine.reconcile((first as { operationId: string }).operationId);
  assert.equal(reconciled.result, 'succeeded'); // provider evidence, not "terms were not recorded"
  assert.equal(sandbox.captures, 1); // exactly one financial effect
});

test('a reservation id reused with different terms is refused, never silently returned', async () => {
  const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2 }] });
  await budget.reserve({ id: 'r-1', principalId: 'ben', operationId: 'op-1', amount: money(100, USD) });
  // Same hold: idempotent.
  const again = await budget.reserve({ id: 'r-1', principalId: 'ben', operationId: 'op-1', amount: money(100, USD) });
  assert.equal(again.amount.minor, 100);
  // Different amount or operation: refuse, never hand back the smaller hold.
  await assert.rejects(
    () => budget.reserve({ id: 'r-1', principalId: 'ben', operationId: 'op-1', amount: money(900, USD) }),
    BudgetExceededError,
  );
  await assert.rejects(
    () => budget.reserve({ id: 'r-1', principalId: 'ben', operationId: 'op-2', amount: money(100, USD) }),
    BudgetExceededError,
  );
});

test('a refused reservation leaves no creation lock behind', async () => {
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perOperation: 500 }] });
  await assert.rejects(() => budget.reserve({ id: 'r-2', principalId: 'ben', operationId: 'op-1', amount: money(900, USD) }), BudgetExceededError);
  // The retry with a valid amount must not be blocked by the earlier attempt.
  const ok = await budget.reserve({ id: 'r-2', principalId: 'ben', operationId: 'op-1', amount: money(400, USD) });
  assert.equal(ok.state, 'held');
});

test('settled spend counts for the whole window, not just until the hold expires', async () => {
  const clock = { now: 1_000_000_000 };
  const store = new MemoryStore({ now: () => clock.now });
  const budget = new SpendBudget({ store, now: () => clock.now, limits: [{ currency: 'USD', decimals: 2, perWindow: 2000, windowSeconds: 3600 }] });
  const hold = await budget.reserve({ id: 'r1', principalId: 'ben', operationId: 'op1', amount: money(1500, USD), ttlSeconds: 30 });
  await budget.settle(hold.id);
  // Long past the hold's TTL, but still inside the accounting window.
  clock.now += 120_000;
  assert.equal(await budget.windowTotal('USD'), 1500, 'settled spend is kept for the window');
  await assert.rejects(
    () => budget.reserve({ id: 'r2', principalId: 'ben', operationId: 'op2', amount: money(1000, USD) }),
    (error: Error) => error instanceof BudgetExceededError,
  );
});

test('an unconfigured currency is refused under a limit policy unless allowed', async () => {
  const limits = [{ currency: 'USD', decimals: 2, perWindow: 1000 }];
  const strict = new SpendBudget({ store: new MemoryStore(), limits });
  await assert.rejects(
    () => strict.reserve({ id: 'e1', principalId: 'ben', operationId: 'op1', amount: money(100, { code: 'EUR', decimals: 2 }) }),
    /No budget is configured for EUR/,
  );
  const open = new SpendBudget({ store: new MemoryStore(), limits, allowUnconfiguredCurrencies: true });
  const reservation = await open.reserve({ id: 'e2', principalId: 'ben', operationId: 'op2', amount: money(100, { code: 'EUR', decimals: 2 }) });
  assert.equal(reservation.amount.format.code, 'EUR');
});

test('a payment consumes its policy use - a bounded rule expires after its allowance', async () => {
  const policy = new ToolPolicy([{ effect: 'allow', tool: 'widget', maxUses: 2 }]);
  const { engine } = makeEngine({ policy });
  assert.equal((await pay(engine, { idempotencyKey: 'b-1' })).result, 'paid');
  assert.equal((await pay(engine, { idempotencyKey: 'b-2' })).result, 'paid');
  const third = await pay(engine, { idempotencyKey: 'b-3' });
  assert.equal(third.result, 'declined');
  assert.match(third.note ?? '', /Policy/);
});

test('a simulated method refuses to run in production unless explicitly allowed', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const strict = new SandboxMethod();
    const refused = await pay(makeEngine({ sandbox: strict }).engine);
    assert.equal(refused.result, 'failed');
    assert.match(refused.note ?? '', /refuses to run in production/);
    assert.equal(strict.dispatches.length, 0, 'nothing is simulated');

    const deliberate = new SandboxMethod({ allowInProduction: true });
    const allowed = await pay(makeEngine({ sandbox: deliberate }).engine);
    assert.equal(allowed.result, 'paid');
    assert.equal(deliberate.dispatches.length, 1);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test('reconciliation asks the method that dispatched, not the changed default', async () => {
  class NamedSandbox extends SandboxMethod {
    statusCalls = 0;
    private readonly methodName: string;
    constructor(name: string, options: ConstructorParameters<typeof SandboxMethod>[0] = {}) {
      super(options);
      this.methodName = name;
    }
    override capabilities() {
      return { ...super.capabilities(), name: this.methodName };
    }
    override async status(input: { idempotencyKey: string; providerReference?: string }) {
      this.statusCalls += 1;
      return super.status(input);
    }
  }
  const backup = new NamedSandbox('sandbox-backup', { behaviors: ['commit-then-drop'] });
  const primary = new NamedSandbox('sandbox');
  const store = new MemoryStore();
  const journal = new OperationJournal({ store });
  const engine = new PaymentsEngine({
    store,
    journal,
    host: { methods: [primary, backup] },
  });
  const first = await pay(engine, { method: 'sandbox-backup' });
  assert.equal(first.result, 'needs-reconcile');
  const reconciled = await engine.reconcile((first as { operationId: string }).operationId);
  assert.equal(reconciled.result, 'succeeded');
  assert.equal(backup.statusCalls, 1);
  assert.equal(primary.statusCalls, 0);
});

// ── PAY-4: the budget under a controlled clock ─────────────────────

const clockBudget = (at: { t: number }, store: MemoryStore, limits = [{ currency: 'USD', decimals: 2, perWindow: 100, windowSeconds: 100 }]) =>
  new SpendBudget({ store, limits, now: () => at.t });

test('settled spend counts to the end of its window, then rolls over', async () => {
  const at = { t: 1_000_000_000 }
  const store = new MemoryStore({ now: () => at.t });
  const budget = clockBudget(at, store);
  await budget.reserve({ id: 'r1', principalId: 'ben', operationId: 'op1', amount: money(80, USD) });
  await budget.settle('r1');
  at.t += 99_000; // inside the same window
  assert.equal(await budget.windowTotal('USD'), 80);
  await assert.rejects(
    budget.reserve({ id: 'r2', principalId: 'ben', operationId: 'op2', amount: money(30, USD) }),
    BudgetExceededError,
  );
  // Past the window end (and the safety margin the settled record keeps).
  at.t += 65_000;
  assert.equal(await budget.windowTotal('USD'), 0);
  const next = await budget.reserve({ id: 'r3', principalId: 'ben', operationId: 'op3', amount: money(30, USD) });
  assert.equal(next.state, 'held');
});

test('an outstanding hold still counts after the window rolls over', async () => {
  const at = { t: 1_000_000_000 }
  const store = new MemoryStore({ now: () => at.t });
  const budget = clockBudget(at, store);
  await budget.reserve({ id: 'h1', principalId: 'ben', operationId: 'op1', amount: money(90, USD) });
  at.t += 130_000; // next window; the hold has not expired
  assert.equal(await budget.windowTotal('USD'), 90);
  await assert.rejects(
    budget.reserve({ id: 'h2', principalId: 'ben', operationId: 'op2', amount: money(20, USD) }),
    BudgetExceededError,
  );
});

test('a restarted budget sees the same holds and settled spend', async () => {
  const at = { t: 1_000_000_000 }
  const store = new MemoryStore({ now: () => at.t });
  const first = clockBudget(at, store);
  await first.reserve({ id: 'r1', principalId: 'ben', operationId: 'op1', amount: money(60, USD) });
  await first.settle('r1');
  await first.reserve({ id: 'r2', principalId: 'ben', operationId: 'op2', amount: money(30, USD) });
  const restarted = clockBudget(at, store);
  assert.equal(await restarted.windowTotal('USD'), 90);
  await assert.rejects(
    restarted.reserve({ id: 'r3', principalId: 'ben', operationId: 'op3', amount: money(20, USD) }),
    BudgetExceededError,
  );
});

test('concurrent workers sharing a store never overspend the cap', async () => {
  const at = { t: 1_000_000_000 }
  const store = new MemoryStore({ now: () => at.t });
  const workers = [clockBudget(at, store), clockBudget(at, store)];
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, index) =>
      workers[index % 2].reserve({ id: `c${index}`, principalId: 'ben', operationId: `op${index}`, amount: money(40, USD) }),
    ),
  );
  const held = results.filter((entry) => entry.status === 'fulfilled').length;
  // The safety invariant: never over the cap. The current tie-break is
  // conservative (only the last holder in order re-checks), so fewer than the
  // cap allows may succeed under a burst - but never more than the cap.
  assert.ok(held >= 1, 'at least one reservation should win');
  const total = await workers[0].windowTotal('USD');
  assert.ok(total <= 100, `window total ${total} must not exceed the cap`);
  assert.equal(total, held * 40);
});

test('a consent is bound to its operation across a restart: a new engine never captures again', async () => {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  let dispatches = 0;
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { dispatches += 1; return dispatch.call(sandbox, input); };
  const build = () => {
    const journal = new OperationJournal({ store });
    const receipts = new Map<string, PaymentReceipt>();
    return new PaymentsEngine({
      store,
      journal,
      host: { methods: [sandbox], receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) } },
    });
  };
  const first = await pay(build(), { idempotencyKey: 'restart-1' });
  assert.equal(first.result, 'paid');
  // A new process over the same durable store: same operation, no second charge.
  const second = await pay(build(), { idempotencyKey: 'restart-1' });
  assert.equal(second.result, 'already-paid');
  assert.equal(dispatches, 1);
});

test('a once-only permission is consumed exactly once under concurrency', async () => {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  let dispatches = 0;
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { dispatches += 1; return dispatch.call(sandbox, input); };
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    policy: new ToolPolicy([{ effect: 'allow', tool: 'widget', maxUses: 1 }]),
    host: { methods: [sandbox] },
  });
  const results = await Promise.all([
    pay(engine, { idempotencyKey: 'once-1' }),
    pay(engine, { idempotencyKey: 'once-2' }),
  ]);
  const paid = results.filter((result) => result.result === 'paid').length;
  const declined = results.filter((result) => result.result === 'declined').length;
  assert.equal(paid, 1);
  assert.equal(declined, 1);
  assert.equal(dispatches, 1);
});

test('ask with a configured gate holds the payment for a human, then pays once approved', async () => {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  let dispatches = 0;
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { dispatches += 1; return dispatch.call(sandbox, input); };
  const approvals = new ApprovalGate({
    store,
    url: (id) => `https://approve.example/approvals/${id}`,
    describe: () => 'Pay USD 12.99 once to Mentor Kitchen Supply',
  });
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    policy: new ToolPolicy([{ effect: 'ask', tool: 'widget' }]),
    approvals,
    host: { methods: [sandbox] },
  });
  const first = await pay(engine, { idempotencyKey: 'ask-1' });
  assert.equal(first.result, 'needs-approval');
  assert.ok(first.approvalUrl);
  assert.equal(dispatches, 0);
  const id = first.approvalUrl.split('/').pop()!;
  await approvals.decide(id, 'approve', { id: 'katie', name: 'katie' });
  const retry = await pay(engine, { idempotencyKey: 'ask-1' });
  assert.equal(retry.result, 'paid');
  assert.equal(dispatches, 1);
});

test('a definitive failure is terminal: it never reads as another worker still processing', async () => {
  const store = new MemoryStore();
  let dispatches = 0;
  let operationId = '';
  const sandbox = new SandboxMethod({ behaviors: ['fail-before'] });
  const dispatch = sandbox.dispatch;
  sandbox.dispatch = (input) => { dispatches += 1; operationId = input.operationId; return dispatch.call(sandbox, input); };
  const engine = new PaymentsEngine({ store, journal: new OperationJournal({ store }), host: { methods: [sandbox] } });
  const first = await pay(engine, { idempotencyKey: 'dead-1' });
  assert.equal(first.result, 'failed');
  const second = await pay(engine, { idempotencyKey: 'dead-1' });
  assert.equal(second.result, 'failed');
  assert.equal(second.definitive, true);
  assert.notEqual(second.result, 'needs-reconcile');
  const reconciled = await engine.reconcile(operationId);
  assert.equal(reconciled.result, 'still-unknown');
  assert.match(reconciled.note, /failed/);
  assert.equal(dispatches, 1);
});

test('budget accounting work does not grow with history', async () => {
  const store = new MemoryStore();
  let clock = 1_000_000;
  const budget = new SpendBudget({
    store,
    limits: [{ currency: 'USD', decimals: 2, perWindow: 10000, windowSeconds: 60 }],
    now: () => clock,
  });
  // Build up a long history: one settled reservation in each of many windows.
  for (let window = 0; window < 100; window += 1) {
    clock += 60_000;
    const hold = await budget.reserve({ id: `old:${window}`, principalId: 'ben', amount: money(1, USD), operationId: `old-${window}` });
    await budget.settle(hold.id);
  }
  const readsPerReserve = async () => {
    // One reserve first: it prunes what stopped counting, so the next one is steady state.
    const warm = await budget.reserve({ id: `warm:${Math.random()}`, principalId: 'ben', amount: money(5, USD), operationId: `warm-${Math.random()}` });
    await budget.settle(warm.id);
    let reads = 0;
    const raw = store.get.bind(store);
    store.get = async (key: string) => { reads += 1; return raw(key); };
    let probe;
    try {
      probe = await budget.reserve({ id: `probe:${Math.random()}`, principalId: 'ben', amount: money(5, USD), operationId: `probe-${Math.random()}` });
    } finally {
      store.get = raw;
    }
    await budget.settle(probe.id);
    return reads;
  };
  const withShortHistory = await readsPerReserve();
  for (let window = 0; window < 400; window += 1) {
    clock += 60_000;
    const hold = await budget.reserve({ id: `more:${window}`, principalId: 'ben', amount: money(1, USD), operationId: `more-${window}` });
    await budget.settle(hold.id);
  }
  const withLongHistory = await readsPerReserve();
  // Five times the history, the same accounting work: the check reads the current window, not the history.
  assert.equal(withLongHistory, withShortHistory);
});

// ── PAY-9: idempotency is scoped to the owner, never global ──────────

const mallory: Principal = { id: 'mallory', name: 'mallory', scopes: ['payments:read', 'payments:pay'], anonymous: false };

const widgetInput = (overrides: Partial<Parameters<PaymentsEngine['pay']>[0]> = {}) => ({
  principal: ben,
  action: 'tool:widget',
  merchant: 'Mentor Kitchen Supply',
  items: [{ id: 'widget', quantity: 1, unit: money(1299, USD) }],
  total: money(1299, USD),
  idempotencyKey: 'order-1',
  tool: 'widget',
  ...overrides,
});

// Seed the durable state exactly as 2.0.1 wrote it: the operation at
// `pay:<key>` and the terms beside it. The fixture is a disposable local copy
// of the old on-disk shape, so it pins the old key format on purpose.
const seedLegacy = async (
  env: ReturnType<typeof makeEngine>,
  input: ReturnType<typeof widgetInput>,
  status: 'succeeded' | 'unknown',
) => {
  const operationId = `pay:${input.idempotencyKey}`;
  const args = {
    action: input.action,
    merchant: input.merchant,
    total: moneyToJSON(input.total),
    fingerprint: env.engine.fingerprint(input),
  };
  await env.journal.begin({ id: operationId, tool: input.tool, args, principal: input.principal, upstreamIdempotent: true });
  await env.store.set(`payments:engine:terms:${operationId}`, {
    merchant: input.merchant,
    total: input.total,
    fingerprint: args.fingerprint,
    method: null,
  });
  if (status === 'succeeded') {
    await env.journal.succeed(operationId, 'legacy-provider-ref');
    env.receipts.set(operationId, {
      operationId,
      principalId: input.principal.id,
      status: 'captured',
      payee: input.merchant,
      total: input.total,
      at: new Date().toISOString(),
      nextAction: 'Nothing further is needed.',
      supportReference: operationId,
    });
  } else {
    await env.journal.start(operationId);
    await env.journal.markUnknown(operationId, 'response dropped');
  }
  return operationId;
};

test('PAY-9: two independent owners reusing one idempotency key each get their own result', async () => {
  const { engine, sandbox } = makeEngine();
  const first = await pay(engine, { idempotencyKey: 'shared-1' });
  assert.equal(first.result, 'paid');
  const second = await pay(engine, { principal: mallory, idempotencyKey: 'shared-1' });
  // The second owner pays their own payment - never ben's outcome.
  assert.equal(second.result, 'paid');
  const r1 = (first as { receipt: PaymentReceipt }).receipt;
  const r2 = (second as { receipt: PaymentReceipt }).receipt;
  assert.notEqual(r1.operationId, r2.operationId);
  assert.equal(r1.principalId, 'ben');
  assert.equal(r2.principalId, 'mallory');
  assert.equal(sandbox.dispatches.length, 2, 'each owner dispatches once');
  assert.notEqual(sandbox.dispatches[0]!.idempotencyKey, sandbox.dispatches[1]!.idempotencyKey, 'the provider sees two distinct keys');
  // Each owner's retry stays theirs.
  const again = await pay(engine, { principal: mallory, idempotencyKey: 'shared-1' });
  assert.equal(again.result, 'already-paid');
  assert.equal((again as { receipt: PaymentReceipt }).receipt.operationId, r2.operationId);
});

test('PAY-9: changed terms are refused for the same owner even after another owner used the key', async () => {
  const { engine, sandbox } = makeEngine();
  await pay(engine, { idempotencyKey: 'k-terms' });
  await pay(engine, { principal: mallory, idempotencyKey: 'k-terms' });
  const changed = await pay(engine, {
    idempotencyKey: 'k-terms',
    total: money(999, USD),
    items: [{ id: 'gadget', quantity: 1, unit: money(999, USD) }],
  });
  assert.equal(changed.result, 'declined');
  assert.match((changed as { note: string }).note, /different terms/);
  assert.equal(sandbox.dispatches.length, 2, 'a refused change never dispatches');
});

test('PAY-9: a 2.0.1 settled record is adopted by its owner and only its owner', async () => {
  const env = makeEngine();
  const input = widgetInput({ idempotencyKey: 'legacy-settled' });
  const operationId = await seedLegacy(env, input, 'succeeded');
  const mine = await pay(env.engine, input);
  assert.equal(mine.result, 'already-paid');
  assert.equal((mine as { receipt: PaymentReceipt }).receipt.operationId, operationId, 'the original receipt is preserved');
  assert.equal(env.sandbox.dispatches.length, 0, 'no second charge for the owner');
  const theirs = await pay(env.engine, { ...input, principal: mallory });
  assert.equal(theirs.result, 'paid');
  assert.notEqual((theirs as { receipt: PaymentReceipt }).receipt.operationId, operationId);
  assert.equal(env.sandbox.dispatches.length, 1);
});

test('PAY-9: an uncertain 2.0.1 outcome is reconciled, never bypassed by a new payment', async () => {
  const env = makeEngine();
  const input = widgetInput({ idempotencyKey: 'legacy-unknown' });
  const operationId = await seedLegacy(env, input, 'unknown');
  const mine = await pay(env.engine, input);
  assert.equal(mine.result, 'needs-reconcile');
  assert.equal((mine as { operationId: string }).operationId, operationId);
  assert.equal(env.sandbox.dispatches.length, 0, 'the owner never dispatches over an uncertain record');
  const theirs = await pay(env.engine, { ...input, principal: mallory });
  assert.equal(theirs.result, 'paid', 'another owner is not blocked by someone else\'s uncertain record');
  assert.equal(env.sandbox.dispatches.length, 1);
});

test('PAY-9: an ACP session/revision key keeps its identity through scoping', async () => {
  const { engine, sandbox } = makeEngine();
  const key = 'acp:session-1:r2';
  const first = await pay(engine, { idempotencyKey: key });
  assert.equal(first.result, 'paid');
  const retry = await pay(engine, { idempotencyKey: key });
  assert.equal(retry.result, 'already-paid');
  assert.equal(sandbox.dispatches.length, 1);
  assert.ok(sandbox.dispatches[0]!.idempotencyKey.includes('session-1'), 'the provider key preserves the session');
  assert.ok(sandbox.dispatches[0]!.idempotencyKey.includes('r2'), 'the provider key preserves the revision');
});

// ── REVIEW.md issue 1: a reconciled outcome is honored on every later call ─
// A provider that committed, dropped the response, and later answered
// definitively must never be reported as captured just because the journal
// has no receipt. Both outcomes, with and without a receipt store, on a
// journal that stays open and on one that is reopened from disk.
test('a reconciled payment keeps its reconciled outcome on the next same-key call', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSqliteStore } = await import('../src/state/sqlite.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  for (const reconciledAs of ['failed', 'succeeded'] as const) {
    for (const withReceipts of [true, false]) {
      for (const reopen of [false, true]) {
        const label = `${reconciledAs}/receipts=${withReceipts}/reopen=${reopen}`;
        const dir = mkdtempSync(join(tmpdir(), 'agentgate-recon-'));
        const dbPath = join(dir, 'journal.db');
        const key = `recon-${reconciledAs}-${withReceipts}-${reopen}`;
        const sandbox = new SandboxMethod({ behaviors: ['commit-then-drop'] });
        const receipts = new Map<string, PaymentReceipt>();
        const open = () => {
          const db = new DatabaseSync(dbPath);
          const store = createSqliteStore(db);
          const journal = new OperationJournal({ store });
          const engine = new PaymentsEngine({
            store,
            journal,
            host: {
              methods: [sandbox],
              ...(withReceipts ? {
                receipts: {
                  save: async (receipt) => { receipts.set(receipt.operationId, receipt); },
                  get: async (id) => receipts.get(id),
                },
              } : {}),
            },
          });
          return { db, store, journal, engine };
        };
        let ctx = open();
        const first = await pay(ctx.engine, { idempotencyKey: key });
        assert.equal(first.result, 'needs-reconcile', label);
        const operationId = (first as { operationId: string }).operationId;

        // The provider's authoritative answer arrives after the fact.
        const entry = [...sandbox.ledger.values()][0]!;
        entry.state = reconciledAs === 'failed' ? 'failed' : 'captured';
        const reconciled = await ctx.engine.reconcile(operationId);
        assert.equal(reconciled.result, reconciledAs === 'failed' ? 'failed' : 'succeeded', label);

        if (reopen) {
          ctx.db.close();
          ctx = open();
        }

        const dispatchesBefore = sandbox.dispatches.length;
        const again = await pay(ctx.engine, { idempotencyKey: key });
        if (reconciledAs === 'failed') {
          assert.equal(again.result, 'failed', label);
          assert.equal(again.definitive, true, label);
          assert.equal((again as { receipt?: PaymentReceipt }).receipt, undefined, `${label}: no paid receipt`);
        } else {
          assert.equal(again.result, 'already-paid', label);
          assert.ok((again as { receipt?: PaymentReceipt }).receipt, `${label}: a paid receipt`);
        }
        assert.equal(sandbox.dispatches.length, dispatchesBefore, `${label}: nothing re-dispatched`);
        ctx.db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

// ── Re-check 2.0.2 finding 2: a replay never invents a capture ───────
// Every authoritative provider outcome (authorized, captured, refunded,
// failed), reached directly (the dispatch answered) or by reconciliation
// (a dropped response, or a settled payment refreshed later), with the host
// receipt store present, missing or expired, on a journal that stays open or
// is reopened from disk. The replay returns exactly the provider's outcome:
// never 'captured' by default, never a receipt for a failure, and never a
// second dispatch.
class ScriptedProvider extends SandboxMethod {
  state: 'authorized' | 'captured' | 'refunded' | 'failed' | 'unknown' = 'captured';
  private readonly mode: 'direct' | 'drop';
  private readonly answer: 'authorized' | 'captured';
  constructor(mode: 'direct' | 'drop', answer: 'authorized' | 'captured') {
    super();
    this.mode = mode;
    this.answer = answer;
  }
  override async dispatch(input: { operationId: string; idempotencyKey: string; amount: ReturnType<typeof money>; payee: string; handlerId: string }) {
    this.dispatches.push({ idempotencyKey: input.idempotencyKey, amount: input.amount });
    this.state = this.answer;
    if (this.mode === 'drop') throw new Error('scripted: response dropped after commit');
    return { ok: true as const, providerReference: 'ref_1', status: this.answer };
  }
  override async status() {
    return this.state === 'unknown' ? { state: 'unknown' as const } : { state: this.state, amount: money(1299, USD) };
  }
}

test('a replay returns the exact provider outcome - never an invented capture - across receipt loss and reopen', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createSqliteStore } = await import('../src/state/sqlite.ts');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  type Path = 'direct' | 'direct-then-reconcile' | 'dropped-then-reconcile';
  const outcomes = ['authorized', 'captured', 'refunded', 'failed'] as const;
  const rows: { path: Path; outcome: (typeof outcomes)[number] }[] = [
    { path: 'direct', outcome: 'authorized' },
    { path: 'direct', outcome: 'captured' },
    ...outcomes.map((outcome) => ({ path: 'direct-then-reconcile' as const, outcome })),
    ...outcomes.map((outcome) => ({ path: 'dropped-then-reconcile' as const, outcome })),
  ];
  let covered = 0;
  for (const { path, outcome } of rows) {
    for (const receiptsMode of ['present', 'missing', 'expired'] as const) {
      for (const reopen of [false, true]) {
        const label = `${path}/${outcome}/receipts=${receiptsMode}/reopen=${reopen}`;
        const dir = mkdtempSync(join(tmpdir(), 'agentgate-replay-'));
        const dbPath = join(dir, 'journal.db');
        const answer = path === 'direct' ? (outcome as 'authorized' | 'captured') : 'authorized';
        const provider = new ScriptedProvider(path === 'dropped-then-reconcile' ? 'drop' : 'direct', answer);
        const receipts = new Map<string, PaymentReceipt>();
        const open = () => {
          const db = new DatabaseSync(dbPath);
          const store = createSqliteStore(db);
          const journal = new OperationJournal({ store });
          const engine = new PaymentsEngine({
            store,
            journal,
            host: {
              methods: [provider],
              ...(receiptsMode !== 'missing' ? {
                receipts: {
                  save: async (receipt) => { receipts.set(receipt.operationId, receipt); },
                  get: async (id) => receipts.get(id),
                },
              } : {}),
            },
          });
          return { db, engine };
        };
        let ctx = open();
        const key = `replay-${path}-${outcome}-${receiptsMode}-${reopen}`;
        const paid = await pay(ctx.engine, { idempotencyKey: key });
        let operationId: string;
        if (path === 'dropped-then-reconcile') {
          assert.equal(paid.result, 'needs-reconcile', label);
          operationId = (paid as { operationId: string }).operationId;
        } else {
          assert.equal(paid.result, 'paid', label);
          const receipt = (paid as { receipt: PaymentReceipt }).receipt;
          assert.equal(receipt.status, answer, `${label}: the dispatch answer is recorded as given`);
          operationId = receipt.operationId;
        }

        if (path !== 'direct') {
          provider.state = outcome; // the provider's later, authoritative answer
          const reconciled = await ctx.engine.reconcile(operationId);
          assert.equal(reconciled.result, outcome === 'failed' ? 'failed' : 'succeeded', label);
        }
        if (receiptsMode === 'expired') receipts.clear(); // the host store's TTL ran out
        if (reopen) {
          ctx.db.close();
          ctx = open();
        }

        provider.state = 'unknown'; // the replay must not depend on asking the provider again
        const again = await pay(ctx.engine, { idempotencyKey: key });
        if (outcome === 'failed') {
          assert.equal(again.result, 'failed', label);
          assert.equal(again.definitive, true, label);
          assert.equal((again as { receipt?: PaymentReceipt }).receipt, undefined, `${label}: no receipt for a failure`);
        } else {
          assert.equal(again.result, 'already-paid', label);
          assert.equal((again as { receipt: PaymentReceipt }).receipt.status, outcome, `${label}: exactly the provider outcome`);
        }
        assert.equal(provider.dispatches.length, 1, `${label}: one dispatch in total`);
        ctx.db.close();
        rmSync(dir, { recursive: true, force: true });
        covered += 1;
      }
    }
  }
  assert.equal(covered, rows.length * 3 * 2);
});

test('a settled payment with no recorded outcome and a silent provider is unresolved, not captured', async () => {
  // Engine outcome and host receipt both gone (a journal carried over from
  // 2.0.1, or a partial restore) and a provider that cannot answer: the
  // replay reports needs-reconcile and dispatches nothing. Once the provider
  // answers, its exact answer is recovered - here a refund.
  const provider = new ScriptedProvider('direct', 'captured');
  const { engine, store, receipts } = makeEngine({ sandbox: provider });
  const paid = await pay(engine, { idempotencyKey: 'lost-outcome' });
  assert.equal(paid.result, 'paid');
  const operationId = (paid as { receipt: PaymentReceipt }).receipt.operationId;
  receipts.clear();
  await store.delete(`payments:engine:outcome:${operationId}`);

  provider.state = 'unknown';
  const unresolved = await pay(engine, { idempotencyKey: 'lost-outcome' });
  assert.equal(unresolved.result, 'needs-reconcile');
  assert.equal((unresolved as { receipt?: PaymentReceipt }).receipt, undefined, 'no synthesized receipt');

  provider.state = 'refunded';
  const recovered = await pay(engine, { idempotencyKey: 'lost-outcome' });
  assert.equal(recovered.result, 'already-paid');
  assert.equal((recovered as { receipt: PaymentReceipt }).receipt.status, 'refunded', 'the provider answer, not captured');
  assert.equal(provider.dispatches.length, 1, 'never dispatched again');
});

test('a delayed duplicate never releases the dispatching worker’s reservation', async () => {
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [{ currency:'USD', decimals:2, perWindow:1299 }] });
  const { engine, journal, sandbox } = makeEngine({ store, budget });
  const begin = journal.begin.bind(journal);
  let pending: Awaited<ReturnType<typeof begin>> | undefined;
  // Two workers have both read the pending record. Resume the slower one
  // after the first worker has committed to dispatch and before it returns.
  journal.begin = async (input) => pending ??= await begin(input);
  const send = sandbox.dispatch.bind(sandbox);
  let second, held;
  sandbox.dispatch = async (request) => {
    second = (await pay(engine)).result;
    held = await budget.windowTotal('USD');
    return send(request);
  };
  assert.equal((await pay(engine)).result, 'paid');
  assert.equal(second, 'needs-reconcile');
  assert.equal(sandbox.dispatches.length, 1);
  assert.equal(held, 1299);
  assert.equal(await budget.windowTotal('USD'), 1299);
  store.dispose();
});

test('a reservation belongs to one principal and one exact asset', async () => {
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [] });
  const request = { id:'usdc', principalId:'ben', operationId:'p1', amount:money(42, moneyFormat('USDC', 6, 'one')) };
  await budget.reserve(request);
  await assert.rejects(budget.reserve({ ...request, principalId:'other' }), BudgetExceededError);
  await assert.rejects(budget.reserve({ ...request, amount:money(42, moneyFormat('USDC', 6, 'two')) }), BudgetExceededError);
  await assert.rejects(budget.reserve({ ...request, amount:money(42, moneyFormat('USDC', 3, 'one')) }), BudgetExceededError);
  assert.throws(() => assertMoney({ minor:42, format:{code:'USD',decimals:2,network:['broken']} }));
  store.dispose();
});

test('settled spend expires on the asset’s own window and a rebuilt index counts only that currency', async () => {
  let time = 0;
  const now = () => time;
  const store = new MemoryStore({ now });
  const budget = new SpendBudget({ store, now, limits:[
    { currency:'USD', decimals:2, windowSeconds:30, perWindow:500 },
    { currency:'JPY', decimals:0, windowSeconds:3600, perWindow:500 },
  ] });
  await budget.reserve({id:'j', principalId:'a',operationId:'j',amount:money(400,moneyFormat('JPY',0))});
  await budget.settle('j');
  assert.equal(await budget.windowTotal('USD'), 0);
  time += 120_000;
  assert.equal(await budget.windowTotal('JPY'), 400);
  store.dispose();
});

test('recovery remembers the chosen method even if the caller used the default', async () => {
  const store = new MemoryStore();
  const journal = new OperationJournal({ store });
  const used = new SandboxMethod({ behaviors:['commit-then-drop'] });
  class Other extends SandboxMethod {
    override capabilities() { return { ...super.capabilities(), name:'other' }; }
  }
  const other = new Other();
  const first = new PaymentsEngine({store,journal,host:{methods:[used,other]}});
  const next = new PaymentsEngine({store,journal,host:{methods:[other,used]}});
  const outcome = await pay(first);
  assert.equal(outcome.result, 'needs-reconcile');
  assert.equal((await next.reconcile(outcome.operationId)).result, 'succeeded');
  store.dispose();
});

test('a revived hold is checked against the current budget, including after an index failure', async () => {
  const store = new MemoryStore();
  const input = (id: string) => ({ id, principalId: ben.id, operationId: id, amount: money(100, USD) });
  const budget = new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perWindow: 100 }] });
  await budget.reserve(input('first'));
  await budget.settle('first');
  const cas = store.compareAndSet.bind(store);
  let fail = true;
  store.compareAndSet = async (...args: Parameters<typeof cas>) => {
    if (fail && args[0].endsWith('live:USD')) {
      fail = false;
      throw new Error('index unavailable');
    }
    return cas(...args);
  };
  await assert.rejects(budget.reserve(input('second')), /index unavailable/);
  await assert.rejects(budget.reserve(input('second')), BudgetExceededError);
  await assert.rejects(budget.reserve(input('second')), /1\.00 USD/);
  assert.equal(await budget.windowTotal('USD'), 100);
  store.dispose();
});

test('a per-operation limit needs no index, and a new cap reconstructs the current window', async () => {
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perOperation: 251 }] });
  await budget.reserve({ id: 'a', principalId: ben.id, operationId: 'a', amount: money(250, USD) });
  await budget.settle('a');
  await assert.rejects(budget.reserve({id:'b', principalId:ben.id, operationId:'b', amount:money(300,USD)}), /3\.00 USD.*2\.51 USD/);
  assert.deepEqual(await store.list('payments:budget:live:'), []);
  const limited = new SpendBudget({ store, limits: [{ currency:'USD', decimals:2, perWindow:300 }] });
  await assert.rejects(limited.reserve({id:'c',principalId:ben.id,operationId:'c',amount:money(100,USD)}), /3\.00 USD/);
  store.dispose();
});

test('reconciliation restores expired holds and racing status checks do not double count', async () => {
  let now = Date.UTC(2026, 2, 21, 4);
  const store = new MemoryStore({ now: () => now });
  const budget = new SpendBudget({ store, now: () => now, limits: [{ currency:'USD',decimals:2,perWindow:1500 }] });
  const { engine, sandbox } = makeEngine({ store, budget, sandbox: new SandboxMethod({ behaviors: ['commit-then-drop'] }) });
  const paid = await pay(engine);
  assert.ok(paid.result === 'needs-reconcile');
  now += 1_000_000;
  assert.equal(await budget.windowTotal('USD'), 0);
  const results = await Promise.all([engine.reconcile(paid.operationId), engine.reconcile(paid.operationId)]);
  assert.ok(results.every((r) => r.result === 'succeeded'));
  assert.equal(await budget.windowTotal('USD'), 1299);
  assert.equal((await pay(engine,{idempotencyKey:'order-2'})).result,'declined');
  assert.equal(sandbox.captures, 1);
  store.dispose();
});

test('a completed payment can be read after the policy allowance is exhausted, but only on the original terms', async () => {
  const {engine, sandbox} = makeEngine({policy: new ToolPolicy([{effect:'allow',tool:'widget',maxUses:1}])});
  assert.equal((await pay(engine)).result,'paid');
  assert.equal((await pay(engine)).result,'already-paid');
  assert.equal((await pay(engine,{merchant:'Other'})).result,'declined');
  assert.equal((await pay(engine,{idempotencyKey:'another'})).result,'declined');
  await assert.rejects(pay(engine,{idempotencyKey:'a'.repeat(256)}), /idempotency/i);
  assert.equal(sandbox.captures,1);
});

test('a lost start CAS response and a transient outcome failure never repeat dispatch', async () => {
  for (const fail of ['lost', 'conflict']) {
    const {engine, store, sandbox} = makeEngine();
    const cas = store.compareAndSet.bind(store);
    let injected = 0;
    store.compareAndSet = async (...args: Parameters<typeof cas>) => {
      const status = (args[2] as Record<string, unknown>)?.status;
      if (status === 'succeeded' && injected === 1) {
        injected++;
        throw new Error('transient journal failure');
      }
      const success = await cas(...args);
      if (success && status === 'running' && !injected) {
        injected++;
        if (fail === 'lost') throw new Error('lost reply');
        return false;
      }
      return success;
    };
    assert.equal((await pay(engine)).result,'paid');
    assert.equal(injected,2);
    assert.equal(sandbox.captures,1);
    store.dispose();
  }
});

test('non-idempotent methods cannot retry uncertain results and cancellation after dispatch still allows recovery', async () => {
  const sandbox = new SandboxMethod({ behaviors: ['commit-then-drop'] });
  Object.defineProperty(sandbox,'idempotent',{value:false});
  const { engine, journal } = makeEngine({ sandbox });
  const dispatch = sandbox.dispatch.bind(sandbox);
  sandbox.dispatch = async (command) => {
    await journal.cancel(command.operationId);
    return dispatch(command);
  };
  const first = await pay(engine);
  assert.ok(first.result === 'needs-reconcile');
  assert.equal((await journal.retry(first.operationId)).allowed, false);
  assert.equal((await engine.reconcile(first.operationId)).result, 'succeeded');
  assert.equal(sandbox.captures, 1);
});

test('high contention is retried and live spend is read in batches', async () => {
  const store = new MemoryStore();
  const budget = new SpendBudget({ store, limits: [{currency:'USD',decimals:2,perWindow:1000}] });
  await Promise.all(Array.from({length: 70}, (_,i) => budget.reserve({
    id:'op'+i, principalId:ben.id, operationId:'op'+i, amount:money(10,USD)
  })));
  let batches = 0;
  const get = store.getMany.bind(store);
  store.getMany = async <T>(keys: readonly string[]) => { batches++; return get<T>(keys); };
  assert.equal(await budget.windowTotal('USD'), 700);
  assert.equal(batches, 1);
  store.dispose();
});
