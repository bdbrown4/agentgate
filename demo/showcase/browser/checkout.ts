// Only the static checkout uses this transport. The page owns its entire
// sandbox, including the provider ledger. No API calls leave the browser.
import { OperationJournal } from '../../../sdks/typescript/src/operations.ts';
import { SpendBudget } from '../../../sdks/typescript/src/payments/budget.ts';
import type { PaymentReceipt } from '../../../sdks/typescript/src/payments/contracts.ts';
import { PaymentsEngine } from '../../../sdks/typescript/src/payments/engine.ts';
import { money, moneyFormat } from '../../../sdks/typescript/src/payments/money.ts';
import { SandboxMethod } from '../../../sdks/typescript/src/payments/sandbox.ts';
import { ToolPolicy } from '../../../sdks/typescript/src/policy.ts';
import { MemoryStore } from '../../../sdks/typescript/src/state.ts';

const products = new Map([['kettle', 'Copper kettle'], ['mitt', 'Oven mitt']]);
const usd = moneyFormat('USD', 2);
const unit = money(1299, usd);
const store = new MemoryStore();
const receipts = new Map<string, PaymentReceipt>();
const principal = { id: 'demo', name: 'Demo visitor', anonymous: false, scopes: ['payments:pay', 'payments:read'] };

// Keep every run of the unknown scenario reproducible. The sandbox records
// the capture before losing its reply. Reconciliation reads that same ledger.
class InterruptedSandbox extends SandboxMethod {
  capabilities() { return { ...super.capabilities(), name: 'sandbox-unknown' }; }
  async dispatch(input: Parameters<SandboxMethod['dispatch']>[0]) {
    const replay = this.ledger.has(input.idempotencyKey);
    const outcome = await super.dispatch(input);
    if (outcome.ok && !replay) throw new Error('Demo sandbox dropped its reply after capture.');
    return outcome;
  }
}

// Deliberately opt in to a simulation on the public Pages demo. The only
// methods registered here are in-memory sandbox methods with simulated=true.
const sandbox = { simulated: true, allowInProduction: true };
const methods = [new SandboxMethod(sandbox), new InterruptedSandbox(sandbox)];
function createEngine(perOperation: number) {
  return new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    policy: new ToolPolicy([{ effect: 'allow', tool: 'checkout__pay' }]),
    budget: new SpendBudget({ store, limits: [{ currency: 'USD', decimals: 2, perOperation }] }),
    host: {
      methods,
      receipts: {
        async save(receipt) { receipts.set(receipt.operationId, receipt); },
        async get(id) { return receipts.get(id); },
      },
    },
  });
}
const normal = createEngine(5 * unit.minor);
const declined = createEngine(500);

export async function checkoutRequest(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(new URL(path, location.origin), init);
  const { pathname, searchParams } = new URL(request.url);
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  if (pathname === '/api/checkout/history' && request.method === 'GET') {
    return reply({ receipts: [...receipts.values()] });
  }
  if (pathname.startsWith('/api/checkout/reconcile/') && request.method === 'POST') {
    const operationId = decodeURIComponent(pathname.slice('/api/checkout/reconcile/'.length));
    return reply(await normal.reconcile(operationId));
  }
  const preview = pathname === '/api/checkout/preview' && request.method === 'GET';
  if (!preview && !(pathname === '/api/checkout/pay' && request.method === 'POST')) {
    return reply({ error: 'Unsupported demo action.' }, 404);
  }
  const data = preview ? Object.fromEntries(searchParams) : await request.json();
  const { product, scenario, expectedRevision, expiresAt, idempotencyKey } = data;
  const title = products.get(product);
  const quantity = Number(data.quantity);
  if (!title || !Number.isInteger(quantity) || quantity < 1 || quantity > 5) {
    return reply({ error: 'Select a demo product and a quantity from 1 to 5.' }, 400);
  }
  const revision = `${product}:${quantity}`;
  const total = money(quantity * unit.minor, usd);
  if (preview) {
    const ttl = data.ttl === '1' ? 1000 : 60000;
    return reply({ product, title, quantity, unit, total, revision, expiresAt: new Date(Date.now() + ttl).toISOString() });
  }
  if (expectedRevision !== revision) {
    return reply({ error: 'quote-changed', note: 'Review the updated order.' }, 409);
  }
  if (!(Date.parse(expiresAt) > Date.now())) {
    return reply({ error: 'quote-expired', note: 'Request a new quote before paying.' }, 409);
  }
  if (!['ok', 'declined', 'expired', 'unknown'].includes(scenario) || !idempotencyKey) {
    return reply({ error: 'Choose a demo scenario and review the total.' }, 400);
  }
  const engine = scenario === 'declined' ? declined : normal;
  return reply(await engine.pay({
    principal, tool: 'checkout__pay', action: 'checkout:pay', merchant: 'Mentor Kitchen Supply',
    items: [{ id: product, quantity, unit }], total, idempotencyKey, expiresAt,
    description: `${quantity} x ${title}`,
    method: scenario === 'unknown' ? 'sandbox-unknown' : 'sandbox',
  }));
}
