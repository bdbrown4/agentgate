import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLibraryGateway, deskSlips } from './gateway.ts';

const call = async (gateway: ReturnType<typeof createLibraryGateway>, name: string, args: unknown, card?: string) => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(card ? { authorization: `Bearer ${card}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = await res.json() as any;
  return { status: res.status, text: body.result?.content?.[0]?.text ?? body.error?.message, code: body.error?.code, isError: body.result?.isError };
};

test('a library card is the identity and the plugin tool lives in its namespace', async () => {
  const gateway = createLibraryGateway();
  const renewed = await call(gateway, 'loans__renew', { bookId: 'b-7' }, 'LIB-1001');
  assert.match(renewed.text, /renewed b-7 "The Overstory" until \d{4}-\d{2}-\d{2} \(renewal 1\/2\)/);
  const second = await call(gateway, 'loans__renew', { bookId: 'b-7' }, 'LIB-1001');
  assert.equal(second.isError, undefined);
  assert.match(second.text, /renewal 2\/2/);
  assert.match((await call(gateway, 'loans__renew', { bookId: 'b-7' }, 'LIB-1001')).text, /out of renewals/);

  const anonymous = await call(gateway, 'loans__renew', { bookId: 'b-7' });
  assert.equal(anonymous.code, -32602);
  assert.equal(anonymous.text, 'Unknown tool: loans__renew');
  const badCard = await call(gateway, 'loans__renew', { bookId: 'b-7' }, 'LIB-9999');
  assert.equal(badCard.status, 401, 'an unknown card is refused, not downgraded to anonymous');
});

test('a scoped tool refuses a card without the scope', async () => {
  const gateway = createLibraryGateway();
  const refused = await call(gateway, 'loans__waive_fine', { bookId: 'b-7' }, 'LIB-1001');
  assert.equal(refused.code, -32602);
  assert.equal(refused.text, 'Unknown tool: loans__waive_fine');
});

test('the approval channel is asked, a human approves, and the retry runs', async () => {
  const gateway = createLibraryGateway();
  const before = deskSlips.length;
  const pending = await call(gateway, 'loans__waive_fine', { bookId: 'b-7' }, 'LIB-2002');
  assert.equal(pending.isError, true);
  assert.match(pending.text, /Approval required/);
  assert.equal(deskSlips.length, before + 1, 'the desk-slip channel delivered the request');
  const slip = deskSlips.at(-1)!;
  assert.equal(slip.tool, 'loans__waive_fine');

  // The requesting librarian cannot decide the request. A signed-in
  // supervisor opens the desk slip and submits that form's CSRF token.
  const self = await gateway.handle(new Request(slip.url, { headers: { authorization: 'Bearer LIB-2002' } }));
  assert.equal(self.status, 401);
  const headers = { authorization: 'Bearer LIB-3003' };
  const review = await gateway.handle(new Request(slip.url, { headers }));
  assert.equal(review.status, 200);
  const csrf = (await review.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const decide = (value: string) => gateway.handle(new Request(slip.url, {
    method: 'POST',
    headers: { ...headers, origin: new URL(slip.url).origin },
    body: new URLSearchParams({ decision: 'approve', csrf: value }),
  }));
  assert.equal((await decide('')).status, 403);
  assert.equal((await decide(csrf)).status, 200);

  const waived = await call(gateway, 'loans__waive_fine', { bookId: 'b-7' }, 'LIB-2002');
  assert.equal(waived.isError, undefined);
  assert.equal(waived.text, 'waived $3.50 on b-7');
});
