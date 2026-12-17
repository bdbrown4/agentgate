import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogMenuJsonLd, catalogProductJsonLd, serializeJsonLd } from '../src/catalog-markup.ts';
import { bakery, loaf, storefront } from './fixtures/storefront.ts';

test('product descriptions travel with their own item, including in the menu, without copying private fields', () => {
  const description = 'A sliced loaf for two. </script> & more';
  const detailed = { ...loaf, description, internalNotes: 'do not publish' };
  const product = catalogProductJsonLd(bakery, detailed);
  const menu = catalogMenuJsonLd({ ...bakery, description: 'Business bio' }, [detailed, loaf]);
  assert.equal(product.description, description);
  assert.equal(menu.description, 'Business bio');
  assert.equal(menu.hasMenu!.hasMenuItem[0].description, description);
  assert.ok(!('description' in menu.hasMenu!.hasMenuItem[1]));
  assert.doesNotMatch(serializeJsonLd(menu), /<|internalNotes|do not publish/);
  assert.equal(JSON.parse(serializeJsonLd(product)).description, description);
  assert.throws(() => catalogProductJsonLd(bakery, { ...loaf, description: '  ' }), TypeError);
});

test('the initial HTML, Markdown, menu and product offer share one public snapshot', () => {
  const { html, markdown } = storefront([loaf]);
  const data = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)![1]);
  const visible = html.split('<main>')[1];
  const standalone = catalogProductJsonLd(bakery, loaf);
  const entry = data.hasMenu.hasMenuItem[0];
  assert.equal(data['@type'], 'Bakery');
  assert.equal(data.areaServed.name, bakery.city);
  assert.equal(data.logo, 'https://bread.example/bakery.png');
  assert.equal(data.hasMenu['@type'], 'Menu');
  assert.deepEqual(entry['@type'], ['MenuItem', 'Product']);
  assert.equal(standalone['@type'], 'Product');
  assert.equal(standalone.url, 'https://bread.example/shop/oat');
  assert.equal(standalone.offers.seller.name, bakery.name);
  assert.deepEqual(entry.offers.seller, { '@id': data['@id'] });
  assert.deepEqual(entry.offers, { ...standalone.offers, seller: entry.offers.seller });
  assert.deepEqual(entry.additionalProperty, standalone.additionalProperty);
  assert.equal(entry.offers['@type'], 'Offer');
  assert.equal(entry.offers.priceCurrency, 'USD');
  assert.equal(entry.offers.price, '7.25');
  assert.equal(entry.offers.inventoryLevel.value, 4);
  assert.equal(entry.offers.availability, 'https://schema.org/InStock');
  assert.equal(entry.offers.availableDeliveryMethod, 'https://schema.org/OnSitePickup');
  for (const fact of ['Oat loaf', '7.25', 'USD', '4', 'Sliced or unsliced', '2027-01-08',
    '2 to 4 PM', 'America/New_York', 'Mentor', 'Order by noon two days before pickup.']) {
    assert.ok(visible.includes(fact), 'Initial HTML missing ' + fact);
    assert.ok(markdown.includes(fact), 'Markdown missing ' + fact);
    assert.ok(JSON.stringify(standalone).includes(fact), 'Product missing ' + fact);
  }
});

test('a closed pickup calendar does not change inventory and sold-out items never promise pickup', () => {
  const closed = catalogProductJsonLd(bakery, { ...loaf, pickups: [] });
  assert.equal(closed.offers.inventoryLevel.value, 4);
  assert.equal(closed.offers.availability, undefined);
  assert.equal(closed.offers.availableDeliveryMethod, undefined);
  const sold = catalogProductJsonLd(bakery, { ...loaf, inventory: 0 });
  assert.equal(sold.offers.availability, 'https://schema.org/OutOfStock');
  assert.equal(sold.offers.availableDeliveryMethod, undefined);
  assert.doesNotMatch(serializeJsonLd(sold), /2027-01-08/);
  const unrestricted = catalogProductJsonLd(bakery, { ...loaf, pickups: undefined });
  assert.equal(unrestricted.offers.availability, 'https://schema.org/InStock');
  assert.equal(unrestricted.offers.availableDeliveryMethod, undefined);
});

test('hiding a stock count preserves availability and pickup rules on the menu and product page', () => {
  for (const [item, expected, pickup] of [
    [{ ...loaf, inventory: 99_999_760 }, 'https://schema.org/InStock', true],
    [{ ...loaf, inventory: 0 }, 'https://schema.org/OutOfStock', false],
    [{ ...loaf, pickups: [] }, undefined, false],
  ] as const) {
    const hidden = { ...item, hideInventoryLevel: true };
    const standalone = catalogProductJsonLd(bakery, hidden);
    const menu = catalogMenuJsonLd(bakery, [hidden, loaf]).hasMenu!;
    assert.equal(menu.hasMenuItem[1].offers.inventoryLevel?.value, loaf.inventory);
    for (const entry of [standalone, menu.hasMenuItem[0]]) {
      assert.ok(!('inventoryLevel' in entry.offers));
      assert.equal(entry.offers.availability, expected);
      assert.equal(entry.offers.availableDeliveryMethod, pickup ? 'https://schema.org/OnSitePickup' : undefined);
      assert.equal(serializeJsonLd(entry).includes('2027-01-08'), pickup);
      assert.doesNotMatch(serializeJsonLd(entry), /99999760|hideInventoryLevel/);
    }
  }
  assert.equal(catalogMenuJsonLd(bakery, [loaf]).hasMenu!.hasMenuItem[0].offers.inventoryLevel.value, 4);
  assert.equal(catalogProductJsonLd(bakery, { ...loaf, hideInventoryLevel: false }).offers.inventoryLevel.value, 4);
});

test('empty menus and missing snapshots give distinct responses without fabricating products', () => {
  assert.deepEqual(catalogMenuJsonLd(bakery, []).hasMenu?.hasMenuItem, []);
  assert.equal(catalogMenuJsonLd(bakery, undefined).hasMenu, undefined);
  for (const doc of Object.values(storefront([]))) assert.match(doc, /Empty menu/);
  for (const doc of Object.values(storefront(undefined))) assert.match(doc, /Menu temporarily unavailable/);
});

test('inline JSON-LD round trips markup and excludes unknown fields on nested records', () => {
  const name = 'Loaf </ScRiPt><b> & "oats" ☕ <!--';
  const owner = { ...bakery, contact: 'staff-only' };
  const item = {
    ...loaf, name, privateAddress: 'staff-only',
    properties: [{ ...loaf.properties[0], memo: 'staff-only' }],
    pickups: [{ ...loaf.pickups[0], publicLocation: undefined, location: 'staff-only' }],
  };
  const encoded = serializeJsonLd(catalogMenuJsonLd(owner, [item]));
  assert.doesNotMatch(encoded, /<|staff-only/);
  assert.equal(JSON.parse(encoded).hasMenu.hasMenuItem[0].name, name);
  const { html, markdown } = storefront([item]);
  assert.equal(html.match(/<\/script>/gi)?.length, 1);
  assert.doesNotMatch(html + markdown, /staff-only/);
});

test('reject malformed public offers rather than publishing misleading prices or stock', () => {
  for (const fields of [
    { price: 'NaN' }, { price: '1e2' }, { price: '-5' }, { inventory: -1 }, { inventory: 1.5 },
    { url: 'file:///tmp/catalog' }, { name: '  ' },
  ]) {
    assert.throws(() => catalogMenuJsonLd(bakery, [{ ...loaf, ...fields }]), TypeError);
    assert.throws(() => catalogProductJsonLd(bakery, { ...loaf, ...fields, hideInventoryLevel: true }), TypeError);
  }
  assert.throws(() => catalogProductJsonLd({ ...bakery, currency: '$' }, loaf), TypeError);
});
