import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { Approver, Principal } from '../src/types.ts';

/**
 * T2: a human decision is enforceable.
 * - The link is navigation only: an authenticated human session with
 *   authority over the request is required before private details render or
 *   a decision is accepted; an agent credential is not a human.
 * - Browser decisions are protected against cross-site posts (signed form).
 * - A decision is single-use and atomic; changed terms need a new decision.
 */

const SESSIONS: Record<string, Approver> = {
  'session-approver': { id: 'human:dana', name: 'Dana Approver', tenant: 'tenant-a' },
  'session-two': { id: 'human:lee', name: 'Lee', tenant: 'tenant-a' },
  'session-other-tenant': { id: 'human:mallory', name: 'Mallory', tenant: 'tenant-b' },
  'session-requester': { id: 'human:ada', name: 'Ada Requester', tenant: 'tenant-a' },
};

let writes = 0;
const createQuote = {
  name: 'create_quote',
  scopes: ['quotes:write'],
  inputSchema: { type: 'object', properties: { sku: { type: 'string' }, quantity: { type: 'number' } }, required: ['sku', 'quantity'] },
  handler: (args: { sku: string; quantity: number }) => {
    writes += 1;
    return { content: [{ type: 'text' as const, text: `draft for ${args.quantity} x ${args.sku}` }] };
  },
};

const makeGateway = () => {
  writes = 0;
  return createAgentGateway({
    site: { name: 'Quotes Inc', url: 'https://quotes.example' },
    auth: {
      verify: (token: string): Principal | undefined =>
        token === 'ada-key'
          ? { id: 'human:ada', name: 'ada', tenant: 'tenant-a', scopes: ['quotes:write'], anonymous: false }
          : token === 'agent-key'
            ? { id: 'agent:bot', name: 'agent', tenant: 'tenant-a', scopes: ['quotes:write'], anonymous: false }
            : undefined,
    },
    mcp: { tools: [createQuote] },
    approvals: {
      require: ['create_quote'],
      csrfSecret: 'test-secret',
      separateRequester: true,
      describe: (_tool, args) => `${(args as any).quantity} x ${(args as any).sku}`,
      authenticateApprover: (request) => {
        const cookie = request.headers.get('cookie') ?? '';
        const session = /session=([\w-]+)/.exec(cookie)?.[1];
        if (!session) return undefined;
        // An agent credential is never a human session.
        return SESSIONS[session];
      },
    },
  });
};

const call = async (gateway: ReturnType<typeof makeGateway>, key: string, args: unknown) => {
  const res = await gateway.handle(new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_quote', arguments: args } }),
  }));
  const body = await res.json() as any;
  return body.result.content[0].text as string;
};

const pendingId = async (gateway: ReturnType<typeof makeGateway>, key = 'ada-key', args: unknown = { sku: 'WIDGET', quantity: 2 }) => {
  const text = await call(gateway, key, args);
  const match = /\/approvals\/([A-Za-z0-9_-]+)/.exec(text);
  assert.ok(match, `no approval link in: ${text}`);
  return match[1];
};

const get = (gateway: ReturnType<typeof makeGateway>, id: string, cookie?: string) =>
  gateway.handle(new Request(`https://quotes.example/approvals/${id}`, { headers: cookie ? { cookie } : {} }));

const post = (gateway: ReturnType<typeof makeGateway>, id: string, fields: Record<string, string>, cookie?: string) =>
  gateway.handle(new Request(`https://quotes.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
  }));

const csrfFrom = (page: string) => {
  const match = /name="csrf" value="([^"]+)"/.exec(page);
  assert.ok(match, 'approval page has no signed form token');
  return match[1];
};

test('the approval link alone shows no private details', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const res = await get(gateway, id);
  assert.equal(res.status, 401);
  const body = await res.text();
  assert.doesNotMatch(body, /WIDGET/);
  assert.doesNotMatch(body, /2 x/);
});

test('an agent credential is not a human session', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const res = await get(gateway, id, 'session=agent-key');
  assert.equal(res.status, 401);
});

test('an authenticated approver sees the material terms in plain language', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const res = await get(gateway, id, 'session=session-approver');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /2 x WIDGET/);
});

test('an approver from another tenant has no authority over the request', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const res = await get(gateway, id, 'session=session-other-tenant');
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /WIDGET/);
});

test('decisions bind the signed-in reviewer and the origin', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const csrf = csrfFrom(await (await get(gateway, id, 'session=session-approver')).text());
  assert.equal((await post(gateway, id, { decision: 'approve', csrf }, 'session=session-two')).status, 403);
  for (const [key, value] of [['origin', 'https://foreign.example'], ['sec-fetch-site', 'cross-site']] as const) {
    const response = await gateway.handle(new Request(`https://quotes.example/approvals/${id}`, {
      method: 'POST', headers: { cookie: 'session=session-approver', [key]: value },
      body: new URLSearchParams({ decision: 'approve', csrf }),
    }));
    assert.equal(response.status, 403);
  }
  assert.equal((await post(gateway, id, { decision: 'approve', csrf }, 'session=session-approver')).status, 200);
});

test('a decision without a signed form token is rejected', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const res = await post(gateway, id, { decision: 'approve' }, 'session=session-approver');
  assert.equal(res.status, 403);
  assert.equal(writes, 0);
});

test('a decision without a human session is rejected', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const page = await (await get(gateway, id, 'session=session-approver')).text();
  const res = await post(gateway, id, { decision: 'approve', csrf: csrfFrom(page) });
  assert.equal(res.status, 401);
  assert.equal(writes, 0);
});

test('the requester cannot approve their own request when separation is on', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const page = await get(gateway, id, 'session=session-requester');
  assert.equal(page.status, 403);
  assert.doesNotMatch(await page.text(), /WIDGET/);
  const res = await post(gateway, id, { decision: 'approve' }, 'session=session-requester');
  assert.equal(res.status, 403);
  assert.equal(writes, 0);
});

test('an approved decision is single-use and recorded with the approver', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const page = await (await get(gateway, id, 'session=session-approver')).text();
  const res = await post(gateway, id, { decision: 'approve', csrf: csrfFrom(page) }, 'session=session-approver');
  assert.equal(res.status, 200);
  const record = await gateway.approvals!.get(id);
  assert.equal(record?.status, 'granted');
  assert.equal(record?.approverId, 'human:dana');
  assert.ok(record?.decidedAt);

  const again = await call(gateway, 'ada-key', { sku: 'WIDGET', quantity: 2 });
  assert.match(again, /draft for 2 x WIDGET/);
  assert.equal(writes, 1);

  const retry = await call(gateway, 'ada-key', { sku: 'WIDGET', quantity: 2 });
  assert.match(retry, /approval|Approval/); // consumed: a new decision is needed
  assert.equal(writes, 1);
});

test('changed terms need a fresh decision: the old approval authorizes zero writes', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway, 'ada-key', { sku: 'WIDGET', quantity: 2 });
  const page = await (await get(gateway, id, 'session=session-approver')).text();
  await post(gateway, id, { decision: 'approve', csrf: csrfFrom(page) }, 'session=session-approver');

  const changed = await call(gateway, 'ada-key', { sku: 'WIDGET', quantity: 5 });
  assert.match(changed, /approval|Approval/);
  assert.equal(writes, 0);
});

test('two concurrent decisions: exactly one wins', async () => {
  const gateway = makeGateway();
  const id = await pendingId(gateway);
  const page = await (await get(gateway, id, 'session=session-approver')).text();
  const token = csrfFrom(page);
  const [a, b] = await Promise.all([
    post(gateway, id, { decision: 'approve', csrf: token }, 'session=session-approver'),
    post(gateway, id, { decision: 'deny', csrf: token }, 'session=session-approver'),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const record = await gateway.approvals!.get(id);
  assert.ok(record!.status === 'granted' || record!.status === 'denied');
});

test('without an authenticated approver, a decision is refused - the requester knows the link', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Quotes Inc', url: 'https://quotes.example' },
    auth: { keys: [{ key: 'agent-key', name: 'agent', scopes: ['quotes:write'] }] },
    mcp: { tools: [createQuote] },
    approvals: { require: ['create_quote'] },
  });
  const text = await call(gateway, 'agent-key', { sku: 'WIDGET', quantity: 2 });
  const id = /\/approvals\/([A-Za-z0-9_-]+)/.exec(text)![1];
  const res = await gateway.handle(new Request(`https://quotes.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ decision: 'approve' }).toString(),
  }));
  assert.equal(res.status, 401);
  assert.equal((await gateway.approvals!.get(id))?.status, 'pending');
});
