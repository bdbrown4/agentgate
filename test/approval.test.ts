import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { ApprovalGate } from '../src/approval.ts';
import { MemoryStore } from '../src/state.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';
import type { Principal } from '../src/types.ts';

let runs = 0;
const chargeTool: McpTool = {
  name: 'charge_card',
  public: true,
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  handler: (args: { amount: number }) => {
    runs += 1;
    return { content: [{ type: 'text', text: `charged ${args.amount}` }] };
  },
};

const makeGateway = (approvals: Record<string, unknown> = {}) => {
  runs = 0;
  return createAgentGateway({
    site: { name: 'Approvals Inc', url: 'https://approve.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben' }, { key: 'mallory-key', name: 'mallory' }] },
    mcp: { tools: [chargeTool] },
    approvals: { require: ['charge_card'], allowAnonymousDecisions: true, ...approvals },
  });
};

const call = (gateway: ReturnType<typeof makeGateway>, key: string | undefined, args: unknown, tool = 'charge_card') =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
  }));

const callText = async (gateway: ReturnType<typeof makeGateway>, key: string | undefined, args: unknown, tool = 'charge_card') => {
  const body = await (await call(gateway, key, args, tool)).json();
  return { text: body.result?.content?.[0]?.text ?? body.error?.message, isError: Boolean(body.result?.isError) };
};

const approvalIdFrom = (text: string): string => {
  const match = /\/approvals\/([A-Za-z0-9_-]+)/.exec(text);
  assert.ok(match, `no approval link in: ${text}`);
  return match[1];
};

const decide = (gateway: ReturnType<typeof makeGateway>, id: string, decision: 'approve' | 'deny') =>
  gateway.handle(new Request(`https://approve.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `decision=${decision}`,
  }));

test('a tool nobody gated runs without an approval', async () => {
  const gateway = makeGateway({ require: [] });
  assert.equal((await callText(gateway, undefined, { amount: 1 })).text, 'charged 1');
  assert.equal(runs, 1);
});

test('a gated tool answers with an approval link instead of running', async () => {
  const gateway = makeGateway();
  const { text, isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.match(text, /Approval required/);
  assert.match(text, /https:\/\/approve\.example\/approvals\/[A-Za-z0-9_-]+/);
  assert.equal(runs, 0);
});

test('after a human approves on the page, the retry runs - exactly once', async () => {
  const gateway = makeGateway();
  const id = approvalIdFrom((await callText(gateway, 'ben-key', { amount: 5 })).text);

  const page = await gateway.handle(new Request(`https://approve.example/approvals/${id}`));
  const html = await page.text();
  assert.match(html, /charge_card/);
  assert.match(html, /name="decision" value="approve"/);

  const posted = await decide(gateway, id, 'approve');
  assert.equal(posted.status, 200);

  assert.equal((await callText(gateway, 'ben-key', { amount: 5 })).text, 'charged 5');
  assert.equal(runs, 1);

  // Single use: the same approval must not unlock a second run.
  const again = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(again.isError, true);
  assert.match(again.text, /Approval required/);
  assert.equal(runs, 1);
});

test('a denied approval blocks the call', async () => {
  const gateway = makeGateway();
  const id = approvalIdFrom((await callText(gateway, 'ben-key', { amount: 5 })).text);
  await decide(gateway, id, 'deny');
  const { text, isError } = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(isError, true);
  assert.match(text, /denied/i);
  assert.equal(runs, 0);
});

test('an approval is bound to the principal that asked', async () => {
  const gateway = makeGateway();
  const id = approvalIdFrom((await callText(gateway, 'ben-key', { amount: 5 })).text);
  await decide(gateway, id, 'approve');
  const shot = await callText(gateway, 'mallory-key', { amount: 5 });
  assert.equal(shot.isError, true);
  assert.match(shot.text, /Approval required/);
  assert.equal(runs, 0);
});

test('an approval is bound to the exact arguments', async () => {
  const gateway = makeGateway();
  const id = approvalIdFrom((await callText(gateway, 'ben-key', { amount: 5 })).text);
  await decide(gateway, id, 'approve');
  const shot = await callText(gateway, 'ben-key', { amount: 500 });
  assert.equal(shot.isError, true);
  assert.match(shot.text, /Approval required/);
  assert.equal(runs, 0);
});

test('an expired approval is no longer usable', async () => {
  const gateway = makeGateway({ ttlMs: 0 });
  const first = approvalIdFrom((await callText(gateway, 'ben-key', { amount: 5 })).text);
  await decide(gateway, first, 'approve');
  const second = await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(second.isError, true);
  const nextId = approvalIdFrom(second.text);
  assert.notEqual(nextId, first, 'a fresh approval should have been created');
  assert.equal(runs, 0);
});

test('onRequest is told about a new approval with its link', async () => {
  const seen: { tool: string; url: string }[] = [];
  const gateway = makeGateway({ onRequest: (request: { tool: string; url: string }) => seen.push(request) });
  await callText(gateway, 'ben-key', { amount: 5 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tool, 'charge_card');
  assert.match(seen[0].url, /^https:\/\/approve\.example\/approvals\//);
});

test('the approval page escapes the arguments it shows', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Approvals Inc', url: 'https://approve.example' },
    mcp: {
      tools: [{
        name: 'echo_tool',
        public: true,
        inputSchema: { type: 'object' },
        handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
      }],
    },
    approvals: { require: ['echo_tool'], allowAnonymousDecisions: true },
  });
  const text = (await callText(gateway as ReturnType<typeof makeGateway>, undefined, { note: '<script>alert(1)</script>' }, 'echo_tool')).text;
  const html = await (await gateway.handle(new Request(`https://approve.example/approvals/${approvalIdFrom(text)}`))).text();
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag leaked into the page');
  assert.match(html, /&lt;script&gt;/);
});

test('an unknown approval id is a 404', async () => {
  const gateway = makeGateway();
  const res = await gateway.handle(new Request('https://approve.example/approvals/nope'));
  assert.equal(res.status, 404);
});

// ── Independent human authorization ──────────────────────────────────

const agentPrincipal: Principal = { id: 'agent-1', name: 'agent', scopes: [], anonymous: false };
const pendingId = (outcome: { kind: string; id?: string }) => {
  assert.equal(outcome.kind, 'pending');
  return outcome.id!;
};

test('an anonymous grant authorizes nothing when independence is required', async () => {
  const gateway = makeGateway();
  const gate = gateway.approvals!;
  const id = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 7 }, { independent: true }));
  await gate.decide(id, 'approve'); // granted, but no identified approver
  const next = await gate.check(agentPrincipal, 'charge_card', { amount: 7 }, { independent: true });
  assert.equal(next.kind, 'pending'); // never 'approved'
  assert.notEqual((next as { id: string }).id, id);
});

test('the requester cannot approve their own request when independence is required', async () => {
  const gateway = makeGateway();
  const gate = gateway.approvals!;
  const id = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 8 }, { independent: true }));
  await gate.decide(id, 'approve', { id: 'agent-1', name: 'agent' });
  const next = await gate.check(agentPrincipal, 'charge_card', { amount: 8 }, { independent: true });
  assert.equal(next.kind, 'pending');
});

test('an identified other human unlocks the call', async () => {
  const gateway = makeGateway();
  const gate = gateway.approvals!;
  const id = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 9 }, { independent: true }));
  await gate.decide(id, 'approve', { id: 'ben-1', name: 'ben' });
  const next = await gate.check(agentPrincipal, 'charge_card', { amount: 9 }, { independent: true });
  assert.equal(next.kind, 'approved');
});

test('a decision is refused on a store without atomic compareAndSet', async () => {
  const base = new MemoryStore();
  const store = {
    get: base.get.bind(base),
    set: base.set.bind(base),
    delete: base.delete.bind(base),
    incr: base.incr.bind(base),
    take: base.take.bind(base),
    list: base.list.bind(base),
    takeIsAtomic: true,
  } as unknown as MemoryStore;
  const gate = new ApprovalGate({ store, url: (id) => `https://approve.example/approvals/${id}` });
  const id = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 1 }));
  await assert.rejects(() => gate.decide(id, 'approve'), /compareAndSet/);
});

test('a principal cannot pile up unbounded pending approvals; identical requests reuse one', async () => {
  const store = new MemoryStore();
  const gate = new ApprovalGate({ store, url: (id) => `https://approve.example/approvals/${id}`, pendingLimit: 3 });
  // The same terms always reuse the same pending approval (one human interrupt).
  const a = await gate.check(agentPrincipal, 'charge_card', { amount: 1 });
  const again = await gate.check(agentPrincipal, 'charge_card', { amount: 1 });
  assert.deepEqual(again, a);
  // Different terms are different interrupts, but the pile is capped.
  await gate.check(agentPrincipal, 'charge_card', { amount: 2 });
  await gate.check(agentPrincipal, 'charge_card', { amount: 3 });
  await assert.rejects(() => gate.check(agentPrincipal, 'charge_card', { amount: 4 }), /Too many pending approvals/);
});

test('deciding an approval frees its slot - the cap counts open approvals, not lifetime requests', async () => {
  const store = new MemoryStore();
  const gate = new ApprovalGate({ store, url: (id) => `https://approve.example/approvals/${id}`, pendingLimit: 2 });
  const a = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 1 }));
  await gate.check(agentPrincipal, 'charge_card', { amount: 2 });
  await assert.rejects(() => gate.check(agentPrincipal, 'charge_card', { amount: 3 }), /Too many pending approvals/);
  await gate.decide(a, 'deny', { id: 'ben-1', name: 'ben' });
  // The decision freed a slot: a new request is allowed.
  const c = await gate.check(agentPrincipal, 'charge_card', { amount: 3 });
  assert.equal(c.kind, 'pending');
});

test('two concurrent first requests notify once and share one approval', async () => {
  const sent: string[] = [];
  const gate = new ApprovalGate({
    store: new MemoryStore(),
    url: (id) => `https://approve.example/approvals/${id}`,
    onRequest: (request) => sent.push(request.id),
  });
  const principal: Principal = { id: 'ben', name: 'ben', scopes: [], anonymous: false };
  const [first, second] = await Promise.all([
    gate.check(principal, 'charge_card', { amount: 5 }),
    gate.check(principal, 'charge_card', { amount: 5 }),
  ]);
  assert.equal(first.kind, 'pending');
  assert.equal(second.kind, 'pending');
  assert.equal(first.id, second.id, 'both callers see the same approval');
  assert.equal(sent.length, 1, 'the approver is notified once');
  // The deduplicated loser must not keep a pending slot.
  const third = await gate.check(principal, 'charge_card', { amount: 6 });
  assert.equal(third.kind, 'pending');
});

test('concurrent decisions: exactly one wins and a replay changes nothing', async () => {
  const store = new MemoryStore();
  const gate = new ApprovalGate({ store, url: (id) => `https://approve.example/approvals/${id}` });
  const id = pendingId(await gate.check({ id: 'agent-2', name: 'agent', scopes: [], anonymous: false } as Principal, 'charge_card', { amount: 5 }, { independent: true }));
  const [one, two] = await Promise.all([
    gate.decide(id, 'approve', { id: 'katie', name: 'katie' }),
    gate.decide(id, 'deny', { id: 'ben', name: 'ben' }),
  ]);
  const winners = [one, two].filter(Boolean);
  assert.equal(winners.length, 1);
  // A replayed decision is a no-op: the record keeps the winner.
  assert.equal(await gate.decide(id, 'deny', { id: 'ben', name: 'ben' }), undefined);
  const record = await gate.get(id);
  assert.equal(record?.status, winners[0]!.status);
  assert.equal(record?.approverId, winners[0]!.approverId);
});

test('an authenticated approver page: decisions need the page CSRF token', async () => {
  const gateway = makeGateway({
    allowAnonymousDecisions: false,
    csrfSecret: 'test-csrf',
    authenticateApprover: async (req: Request) =>
      req.headers.get('x-approver') === 'katie' ? { id: 'katie', name: 'katie', scopes: [] } : undefined,
  });
  const gate = gateway.approvals!;
  const id = pendingId(await gate.check(agentPrincipal, 'charge_card', { amount: 11 }, { independent: true }));
  const page = (headers: Record<string, string> = {}) =>
    gateway.handle(new Request(`https://approve.example/approvals/${id}`, { headers }));
  // No signed-in approver: no page, no decision.
  assert.equal((await page()).status, 401);
  const shown = await page({ 'x-approver': 'katie' });
  assert.equal(shown.status, 200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await shown.text())![1];
  const post = (body: string) => gateway.handle(new Request(`https://approve.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-approver': 'katie' },
    body,
  }));
  assert.equal((await post('decision=approve')).status, 403);
  assert.equal((await gate.get(id))!.status, 'pending');
  assert.equal((await post(`decision=approve&csrf=${csrf}`)).status, 200);
  const decided = await gate.get(id);
  assert.equal(decided!.status, 'granted');
  assert.equal(decided!.approverId, 'katie');
});

test('replacing a stale pending request frees its slot even with a limit of one', async () => {
  const gate = new ApprovalGate({ store: new MemoryStore(), url: id => id, pendingLimit: 1 });
  const check = (revision: string) => gate.check(agentPrincipal, 'quote', { qty: 1 }, { revision });
  const old = pendingId(await check('1'));
  const fresh = pendingId(await check('2'));
  assert.notEqual(fresh, old);
  assert.equal((await gate.get(old))?.status, 'superseded');
  assert.equal(await gate.decide(old, 'approve'), undefined);
  assert.equal(pendingId(await check('2')), fresh);
});

test('an approval cannot follow a caller into another tenant', async () => {
  const gate = new ApprovalGate({ store: new MemoryStore(), url: id => id });
  const check = (tenant: string) => gate.check({ ...agentPrincipal, tenant }, 'quote', { qty: 1 });
  const id = pendingId(await check('a'));
  await gate.decide(id, 'approve', { id: 'reviewer', name: 'Manager', tenant: 'a' });
  assert.notEqual(pendingId(await check('b')), id);
  assert.equal((await gate.get(id))?.status, 'superseded');
});

test('simultaneous decisions release exactly their own pending slots', async () => {
  const gate = new ApprovalGate({ store: new MemoryStore(), url: id => id, pendingLimit: 10 });
  const ids = () => Promise.all(Array.from({length:10}, async (_, n) =>
    pendingId(await gate.check(agentPrincipal, 'quote', { n }))));
  await Promise.all((await ids()).map(id => gate.revoke(id)));
  assert.equal(new Set(await ids()).size, 10);
});

test('pending slots expire by approval, even when an earlier slot was reused', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const store = new MemoryStore({now: () => now});
  const gate = new ApprovalGate({ store, url: id => id, ttlMs: 1000, pendingLimit: 1 });
  const check = (n: number) => gate.check(agentPrincipal, 'quote', { n });
  const first = pendingId(await check(1));
  now += 700;
  assert.ok(await gate.revoke(first));
  const second = pendingId(await check(2));
  now += 450;
  await assert.rejects(check(3), /too many pending/i);
  assert.equal(pendingId(await check(2)), second);
  now += 551;
  assert.notEqual(pendingId(await check(3)), second);
});
