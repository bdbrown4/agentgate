// ── Payments surface: HTTP and MCP entries share one engine ─────────
// Policy, approval, budget and journal apply identically whichever
// surface a client uses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import { OperationJournal } from '../src/operations.ts';
import { ToolPolicy } from '../src/policy.ts';
import { SpendBudget } from '../src/payments/budget.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { mountPayments, catalogPrice } from '../src/payments/surface.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';

const USD = moneyFormat('USD', 2);

const setup = (options: { budget?: SpendBudget; policy?: ToolPolicy; requireApproval?: boolean } = {}) => {
  const store = new MemoryStore();
  const sandbox = new SandboxMethod();
  const receipts = new Map<string, PaymentReceipt>();
  const journal = new OperationJournal({ store });
  const policy = options.policy ?? new ToolPolicy([{ effect: 'allow', tool: '*' }]);
  // The gateway owns the approval gate; the engine uses the same one, so a
  // decision made on the approval page is what the engine re-reads.
  const gateway = createAgentGateway({
    site: { name: 'Pay Co', url: 'https://pay.example' },
    auth: {
      keys: [
        { key: 'ben-key', name: 'ben', scopes: ['payments:read', 'payments:pay'] },
        { key: 'mallory-key', name: 'mallory', scopes: ['payments:read'] },
      ],
    },
    mcp: { tools: [] },
    state: store,
    approvals: options.requireApproval
      ? { require: [], allowAnonymousDecisions: true, describe: () => 'Pay USD 12.99 once to Mentor Kitchen Supply' }
      : undefined,
  });
  const engine = new PaymentsEngine({
    store,
    journal,
    policy,
    budget: options.budget,
    approvals: gateway.approvals,
    host: {
      methods: [sandbox],
      receipts: { save: async (r) => { receipts.set(r.operationId, r); }, get: async (id) => receipts.get(id) },
    },
  });
  mountPayments(gateway, {
    engine,
    merchant: 'Mentor Kitchen Supply',
    price: catalogPrice({ widget: money(1299, USD) }, 'r1'),
  });
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  return { gateway, sandbox, receipts, journal, policy, engine, auth };
};

const quote = (gateway: ReturnType<typeof setup>['gateway'], auth: Record<string, string>, q = 1) =>
  gateway.handle(new Request(`https://pay.example/payments/quote?item=widget&quantity=${q}`, { headers: auth }));

const payHttp = (gateway: ReturnType<typeof setup>['gateway'], auth: Record<string, string>, body: Record<string, unknown>) =>
  gateway.handle(new Request('https://pay.example/payments/pay', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(body),
  }));

const callMcpTool = (gateway: ReturnType<typeof setup>['gateway'], auth: Record<string, string>, args: Record<string, unknown>) =>
  gateway.handle(new Request('https://pay.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'payments__pay', arguments: args } }),
  }));

test('a free gateway registers no payment routes or tools', async () => {
  const gateway = createAgentGateway({ site: { name: 'Free Co', url: 'https://free.example' } });
  const res = await gateway.handle(new Request('https://free.example/payments/quote?item=x'));
  assert.equal(res.status, 404);
  assert.equal(gateway.tools.has('payments__pay'), false);
});

test('a quote is a preview: no order, no operation, no reservation', async () => {
  const { gateway, auth, journal, sandbox } = setup();
  const res = await quote(gateway, auth('ben-key'), 2);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total.minor, 2598);
  assert.equal(body.action, 'preview');
  assert.deepEqual(await journal.get('pay:q1'), undefined);
  assert.equal(sandbox.dispatches.length, 0);
});

test('paying without authority is refused; read scope cannot pay', async () => {
  const { gateway, auth, sandbox } = setup();
  const res = await payHttp(gateway, auth('mallory-key'), { item: 'widget', idempotencyKey: 'o1' });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /payments:pay/);
  assert.equal(sandbox.dispatches.length, 0);
});

test('approval gates the payment; the same request after approval pays once', async () => {
  const { gateway, auth, sandbox } = setup({ requireApproval: true });
  const first = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'o1' });
  assert.equal(first.status, 202);
  const pending = await first.json();
  assert.equal(pending.result, 'needs-approval');
  assert.equal(sandbox.dispatches.length, 0);
  // The human decides - as an identified approver, since payments demand one.
  const approvalId = pending.approvalUrl.split('/').pop();
  const decided = await gateway.approvals!.decide(approvalId!, 'approve', { id: 'ben-1', name: 'ben' });
  assert.ok(decided);
  const second = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'o1' });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).result, 'paid');
  assert.equal(sandbox.captures, 1);
});

test('a declined approval means no dispatch', async () => {
  const { gateway, auth, sandbox } = setup({ requireApproval: true });
  const first = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'o1' });
  const pending = await first.json();
  const approvalId = pending.approvalUrl.split('/').pop();
  await gateway.handle(new Request(`https://pay.example/approvals/${approvalId}`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=deny',
  }));
  const second = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'o1' });
  assert.equal(second.status, 403);
  assert.equal(sandbox.dispatches.length, 0);
});

test('HTTP and MCP entries never double-charge one idempotency key', async () => {
  const { gateway, auth, sandbox } = setup();
  const viaHttp = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'order-9' });
  assert.equal(viaHttp.status, 200);
  const viaMcp = await callMcpTool(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'order-9' });
  const body = await viaMcp.json();
  assert.match(body.result.content[0].text, /Already paid/);
  assert.equal(sandbox.dispatches.length, 1);
  assert.equal(sandbox.captures, 1);
});

test('the MCP entry enforces the same policy: a paused policy stops it', async () => {
  const { gateway, auth, policy, sandbox } = setup();
  policy.pause();
  const res = await callMcpTool(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'o2' });
  const body = await res.json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /Policy paused/);
  assert.equal(sandbox.dispatches.length, 0);
});

test('receipts are restricted to the entitled principal', async () => {
  const { gateway, auth } = setup();
  const paid = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'mine' });
  const receiptId = (await paid.json()).receipt.operationId as string;
  const own = await gateway.handle(new Request(`https://pay.example/payments/receipts/${receiptId}`, { headers: auth('ben-key') }));
  assert.equal(own.status, 200);
  assert.equal((await own.json()).total.minor, 1299);
  const other = await gateway.handle(new Request(`https://pay.example/payments/receipts/${receiptId}`, { headers: auth('mallory-key') }));
  assert.equal(other.status, 403);
});

test('a concurrent pair cannot overspend the shared cap through the surface', async () => {
  const budget = new SpendBudget({ store: new MemoryStore(), limits: [{ currency: 'USD', decimals: 2, perWindow: 1500, windowSeconds: 3600 }] });
  const { gateway, auth, sandbox } = setup({ budget });
  const [a, b] = await Promise.all([
    payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'c1' }),
    payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'c2' }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 403]);
  assert.equal(sandbox.captures, 1);
});

test('a store outage after approval never dispatches and never marks success', async () => {
  const { gateway, auth, sandbox, journal } = setup();
  // Break the journal's store mid-flight: the next transition throws.
  const store = journal['store'] as MemoryStore;
  const original = store.compareAndSet.bind(store);
  let calls = 0;
  store.compareAndSet = async (...args: Parameters<typeof original>) => {
    calls += 1;
    if (calls > 0) throw new Error('store outage');
    return original(...args);
  };
  const res = await payHttp(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'outage' });
  // The store failed during the operation transition: the engine must not
  // dispatch (it could not record the attempt) and must not claim success.
  assert.notEqual(res.status, 200);
  assert.equal(sandbox.dispatches.length, 0);
});

test('a receipt is only served to its owner - even when the journal record is gone', async () => {
  const { gateway, receipts, auth } = setup();
  // A receipt whose operation journal entry has expired away.
  receipts.set('pay:expired-op', {
    operationId: 'pay:expired-op',
    principalId: 'key:someone-else',
    status: 'captured',
    payee: 'Mentor Kitchen Supply',
    total: money(1299, USD),
    at: new Date().toISOString(),
    nextAction: 'Nothing further is needed.',
    supportReference: 'pay:expired-op',
  });
  const res = await gateway.handle(new Request('https://pay.example/payments/receipts/pay:expired-op', { headers: auth('ben-key') }));
  assert.equal(res.status, 403);
});

test('a receipt with no provable owner is refused, never served', async () => {
  const { gateway, receipts, auth } = setup();
  receipts.set('pay:ownerless', {
    operationId: 'pay:ownerless',
    status: 'captured',
    payee: 'Mentor Kitchen Supply',
    total: money(1299, USD),
    at: new Date().toISOString(),
    nextAction: 'Nothing further is needed.',
    supportReference: 'pay:ownerless',
  });
  const res = await gateway.handle(new Request('https://pay.example/payments/receipts/pay:ownerless', { headers: auth('ben-key') }));
  assert.equal(res.status, 403);
});

test('reconciling an operation the journal does not know is a 404, not a free pass', async () => {
  const { gateway, auth } = setup();
  const res = await gateway.handle(new Request('https://pay.example/payments/reconcile', {
    method: 'POST',
    headers: { ...auth('ben-key'), 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: 'pay:does-not-exist' }),
  }));
  assert.equal(res.status, 404);
});

test('over MCP the requester cannot authorize their own payment - an identified approver can', async () => {
  const { gateway, auth, sandbox } = setup({ requireApproval: true });
  const { createHash } = await import('node:crypto');
  const benId = `key:${createHash('sha256').update('ben-key').digest('hex').slice(0, 8)}`;
  const attempt = async () => {
    const body = await (await callMcpTool(gateway, auth('ben-key'), { item: 'widget', idempotencyKey: 'm1' })).json();
    return body.result.content[0].text as string;
  };
  const first = await attempt();
  assert.match(first, /Approval required/);
  assert.equal(sandbox.dispatches.length, 0);
  // The requester decides their own request: it authorizes nothing.
  const selfId = /\/approvals\/([A-Za-z0-9_-]+)/.exec(first)![1];
  assert.ok(await gateway.approvals!.decide(selfId, 'approve', { id: benId, name: 'ben' }));
  const afterSelf = await attempt();
  assert.match(afterSelf, /Approval required/);
  assert.equal(sandbox.dispatches.length, 0);
  // An identified human who is not the requester: the payment goes through.
  const secondId = /\/approvals\/([A-Za-z0-9_-]+)/.exec(afterSelf)![1];
  assert.ok(await gateway.approvals!.decide(secondId, 'approve', { id: 'katie-1', name: 'katie' }));
  const paid = await attempt();
  assert.match(paid, /^Paid/);
  assert.equal(sandbox.captures, 1);
});

test('only the internal receipt stores its owner, across pay, MCP replay and reconcile', async () => {
  const {gateway, auth, receipts} = setup();
  const headers = auth('ben-key');
  const body = {item:'widget', idempotencyKey:'private'};
  const paid = await (await payHttp(gateway, headers, body)).json();
  const operationId = paid.receipt.operationId;
  assert.ok(receipts.get(operationId)?.principalId);
  const replay = await (await callMcpTool(gateway, headers, body)).json();
  const reconciled = await (await gateway.handle(new Request('https://pay.example/payments/reconcile', {
    method:'POST', headers, body:JSON.stringify({operationId}),
  }))).json();
  for (const response of [paid,replay,reconciled]) {
    assert.match(JSON.stringify(response), /captured/);
    assert.doesNotMatch(JSON.stringify(response), /principalId/);
  }
});

test('pay and reconcile reject malformed fields before dispatch', async () => {
  const {gateway, auth, sandbox} = setup();
  for (const body of [null, {item:'widget',idempotencyKey:true}, {item:'widget',idempotencyKey:'   '}, {item:'widget',idempotencyKey:'k',method:[]}, {item:'widget',idempotencyKey:'k',method:'unavailable'}]) {
    assert.equal((await payHttp(gateway,auth('ben-key'),body as Record<string,unknown>)).status,400);
  }
  for (const operationId of [null,42,' ']) {
    const response = await gateway.handle(new Request('https://pay.example/payments/reconcile', {
      method:'POST', headers:auth('ben-key'), body:JSON.stringify(operationId === null ? null : {operationId}),
    }));
    assert.equal(response.status,400);
  }
  assert.equal(sandbox.dispatches.length,0);
});

test('a total that changes the unit scale or network is refused', async () => {
  const {engine}=setup();
  for (const other of [moneyFormat('USD',0),moneyFormat('USD',2,'chain')]) {
    const gateway = createAgentGateway({site:{name:'Test',url:'https://pay.example'},mcp:{tools:[]}});
    const surface=mountPayments(gateway,{engine,merchant:'test',mcpTool:false,price:{revision:()=>'1',price:(_,q)=>money(10*q,q===1?USD:other)}});
    await assert.rejects(surface.quote('widget',2),/not unit x quantity/);
  }
});

test('unexpected price resolver errors stay private and ordinary customer errors remain actionable', async () => {
  const { engine, auth } = setup();
  const gateway = createAgentGateway({ site:{name:'Test',url:'https://pay.example'},
    auth:{keys:[{ key:'ben-key', name:'ben', scopes:['payments:pay','payments:read'] }]}, mcp:{tools:[]} });
  mountPayments(gateway,{engine,merchant:'test',mcpTool:false,price:{
    revision:()=>'1', price:()=>{throw new Error('internal price resolver detail');},
  }});
  const quote = (n: number) => gateway.handle(new Request('https://pay.example/payments/quote?item=widget&quantity='+n,
    { headers: auth('ben-key') }));
  assert.equal((await quote(0)).status, 400);
  for (const response of [await quote(1), await payHttp(gateway,auth('ben-key'),{ item:'widget', idempotencyKey:'test' })]) {
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /internal price resolver detail/);
  }
});
