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
  return { status: res.status, text: body.result?.content?.[0]?.text ?? body.error?.message, isError: body.result?.isError, structured: body.result?.structuredContent };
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
  assert.equal(anonymous.isError, true);
  assert.match(anonymous.text, /loans:write/);
  const badCard = await call(gateway, 'loans__renew', { bookId: 'b-7' }, 'LIB-9999');
  assert.equal(badCard.status, 401, 'an unknown card is refused, not downgraded to anonymous');
});

test('a scoped tool refuses a card without the scope', async () => {
  const gateway = createLibraryGateway();
  const refused = await call(gateway, 'loans__waive_fine', { bookId: 'b-7' }, 'LIB-1001');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /fines:waive|Approval required/);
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

  // The librarian decides on the approval page.
  const path = new URL(slip.url).pathname;
  const decided = await gateway.handle(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'decision=approve',
  }));
  assert.equal(decided.status, 200);

  const waived = await call(gateway, 'loans__waive_fine', { bookId: 'b-7' }, 'LIB-2002');
  assert.equal(waived.isError, undefined);
  assert.equal(waived.text, 'waived $3.50 on b-7');
});
