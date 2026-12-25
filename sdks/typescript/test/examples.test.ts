import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateway as publicCatalog } from '../../../examples/public-catalog/gateway.ts';
import { gateway as protectedShop } from '../../../examples/protected-production/gateway.ts';

test('public-catalog example: discovery lists the public tool and it works anonymously', async () => {
  const card = await (await publicCatalog.handle(new Request('https://catalog.example/.well-known/mcp-server-card.json'))).json() as any;
  assert.deepEqual(card.tools.map((t: any) => t.name), ['search_products']);
  const res = await publicCatalog.handle(new Request('https://catalog.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_products', arguments: { query: 'salt' } } }),
  }));
  const body = await res.json() as any;
  assert.match(body.result.content[0].text, /Kosher Salt/);
  assert.equal(body.result.structuredContent.products[0].image, '/catalog/salt.jpg');
  const compact = await publicCatalog.handle(new Request('https://catalog.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'search_products', arguments: { query: 'salt', responseMode: 'compact' } } }),
  }));
  const { result } = await compact.json() as any;
  assert.deepEqual(result.structuredContent, { products: [{ id: 'salt', name: 'Kosher Salt', price: 4.99 }] });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('protected-production example: anonymous callers see no private tools and are refused', async () => {
  const list = await protectedShop.handle(new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }));
  const names = ((await list.json()) as any).result.tools.map((t: any) => t.name);
  assert.deepEqual(names, []);

  const call = await protectedShop.handle(new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_quote', arguments: { id: 'q-a1' } } }),
  }));
  const body = await call.json() as any;
  assert.deepEqual(body.error, { code: -32602, message: 'Unknown tool: get_quote' });

  const owner = await protectedShop.handle(new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer cust-a' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_quote', arguments: { id: 'q-a1' } } }),
  }));
  assert.match(((await owner.json()) as any).result.content[0].text, /quote q-a1/);
});
