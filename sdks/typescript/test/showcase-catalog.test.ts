import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogLookups, createCatalogTools, createShopProducts, hostedProducts } from '../../../demo/showcase/catalog.ts';
import { findProduct, placeOrder, searchCatalog } from '../../../demo/showcase/gateway.ts';

test('a simulated checkout changes only its own copy of the catalog', () => {
  const hosted = createCatalogLookups(hostedProducts);
  assert.equal(hostedProducts.length, 12);
  assert.ok(Object.isFrozen(hostedProducts));
  assert.ok(hostedProducts.every(p => Object.isFrozen(p) && !('image' in p)));
  assert.equal(findProduct('olive-oil')?.stock, 8);
  const order = placeOrder('shopper@example.com', [{ id: 'olive-oil', qty: 2 }]);
  assert.ok('total' in order && order.total === 25.98);
  assert.equal(searchCatalog('olive oil')[0].stock, 6);
  assert.equal(findProduct('olive-oil')?.image, 'img/olive-oil.jpg');
  assert.equal(createShopProducts().find(p => p.id === 'olive-oil')?.stock, 8);
  const oil = hosted.findProduct('olive-oil');
  assert.equal(oil?.price, 12.99);
  assert.equal(oil?.stock, 8);
  assert.deepEqual(hosted.searchCatalog('olive oil', 12.99), [oil]);
});

test('the shared catalog provides exactly three public read-only tools', () => {
  const tools = createCatalogTools(hostedProducts);
  assert.deepEqual(tools.map(t => t.name).sort(), ['get_product', 'list_categories', 'search_products']);
  for (const tool of tools) {
    assert.equal(tool.public, true);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
  }
});
