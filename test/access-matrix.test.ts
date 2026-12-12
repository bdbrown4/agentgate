import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQuoteShop } from './fixtures/quote-shop.ts';

/**
 * T1 acceptance matrix: every identity against every route to the same
 * operation. Columns: the MCP tool call and the A2A handler that maps to it.
 * Expected: a customer sees exactly their own quote (same tenant!), an
 * operator sees all, everyone else is denied - over both routes.
 */

type Row = { who: string; token?: string; quote: string; expect: 'ok' | 'denied' | 'unauthorized' };

const ROWS: Row[] = [
  { who: 'anonymous', quote: 'q-a1', expect: 'denied' },
  { who: 'customer A (owner)', token: 'tok-a', quote: 'q-a1', expect: 'ok' },
  { who: 'customer A -> B (wrong customer, same tenant)', token: 'tok-a', quote: 'q-b1', expect: 'denied' },
  { who: 'customer A -> C (wrong tenant)', token: 'tok-a', quote: 'q-c1', expect: 'denied' },
  { who: 'customer C (owner)', token: 'tok-c', quote: 'q-c1', expect: 'ok' },
  { who: 'customer C -> A (wrong tenant)', token: 'tok-c', quote: 'q-a1', expect: 'denied' },
  { who: 'operator', token: 'tok-op', quote: 'q-b1', expect: 'ok' },
  { who: 'revoked identity', token: 'tok-revoked', quote: 'q-a1', expect: 'unauthorized' },
];

const mcpCall = async (shop: ReturnType<typeof makeQuoteShop>, token: string | undefined, name: string, args: unknown) => {
  const res = await shop.gateway.handle(
    new Request('https://quotes.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  if (res.status === 401) return { status: 401 as const };
  const body = (await res.json()) as any;
  return { status: res.status, text: body.result?.content?.[0]?.text as string, isError: body.result?.isError === true };
};

const a2aCall = async (shop: ReturnType<typeof makeQuoteShop>, token: string | undefined, text: string) => {
  const res = await shop.gateway.handle(
    new Request('https://quotes.example/a2a', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text }] } } }),
    }),
  );
  if (res.status === 401) return { status: 401 as const };
  const body = (await res.json()) as any;
  return { status: res.status, text: body.result?.parts?.[0]?.text as string };
};

for (const row of ROWS) {
  test(`MCP: ${row.who} reading ${row.quote} is ${row.expect}`, async () => {
    const shop = makeQuoteShop();
    const out = await mcpCall(shop, row.token, 'get_quote', { id: row.quote });
    if (row.expect === 'unauthorized') return assert.equal(out.status, 401);
    assert.equal(out.status, 200);
    if (row.expect === 'ok') {
      assert.match(out.text!, new RegExp(`^quote ${row.quote}`));
      assert.equal(out.isError, false);
    } else if (row.token) {
      assert.equal(out.text, 'Not found');
      assert.equal(out.isError, true);
    } else {
      assert.match(out.text!, /^Forbidden: this tool requires scope\(s\) quotes:read$/);
      assert.equal(out.isError, true);
    }
  });

  test(`A2A: ${row.who} reading ${row.quote} is ${row.expect}`, async () => {
    const shop = makeQuoteShop();
    const out = await a2aCall(shop, row.token, `quote ${row.quote}`);
    if (row.expect === 'unauthorized') return assert.equal(out.status, 401);
    assert.equal(out.status, 200);
    if (row.expect === 'ok') assert.match(out.text!, new RegExp(`^quote ${row.quote}`));
    else if (row.token) assert.equal(out.text, 'Not found');
    else assert.match(out.text!, /^Forbidden: requires quotes:read$/);
  });
}

test('anonymous callers still get the public operation, and no denied call writes', async () => {
  const shop = makeQuoteShop();
  const search = await mcpCall(shop, undefined, 'search_quotes', {});
  assert.equal(search.text, 'quotes: q-a1,q-b1,q-c1');
  await mcpCall(shop, undefined, 'get_quote', { id: 'q-a1' });
  await mcpCall(shop, 'tok-a', 'get_quote', { id: 'q-b1' });
  assert.deepEqual(shop.writes, []);
});
