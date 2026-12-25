// One host-owned snapshot, rendered without a database, client-side script or framework.
import { catalogMenuJsonLd, serializeJsonLd, type CatalogProduct } from '../../src/catalog-markup.ts';
import { webMcpForm } from '../../src/forms.ts';
import { escapeHtml } from '../../src/surfaces/guides.ts';

export const bakery = {
  type: 'Bakery', name: 'Demo Bread', url: 'https://bread.example/shop/', currency: 'USD',
  city: 'Mentor, Ohio', logo: '/bakery.png',
};
export const loaf = {
  sku: 'oat', name: 'Oat loaf', url: 'oat', image: '/oat.png', price: '7.25', inventory: 4,
  properties: [
    { name: 'Slicing', value: 'Sliced or unsliced' },
    { name: 'Pickup policy', value: 'Order by noon two days before pickup.' },
  ],
  pickups: [
    { method: 'Counter', date: '2027-01-08', time: '2 to 4 PM', timeZone: 'America/New_York', publicLocation: 'Mentor' },
  ],
} satisfies CatalogProduct;

export function storefront(items: readonly CatalogProduct[] | undefined) {
  const data = catalogMenuJsonLd(bakery, items);
  const lines = data.hasMenu?.hasMenuItem.flatMap(item => [
    item.name,
    item.offers.price + ' ' + item.offers.priceCurrency,
    item.offers.inventoryLevel.value + ' in inventory',
    ...(item.additionalProperty ?? []).map(p => p.name + ' · ' + p.value),
  ]);
  const content = lines?.length ? lines : [lines ? 'Empty menu' : 'Menu temporarily unavailable'];
  return {
    html: '<!doctype html><title>Shop</title><script type="application/ld+json">' + serializeJsonLd(data) +
      '</script><main>' + content.map(line => '<p>' + escapeHtml(line) + '</p>').join('') + '</main>',
    markdown: content.map(line => '- ' + line.replace(/\s+/g, ' ').replace(/([\\[\]*\x60<>])/g, '\\$1')).join('\n') + '\n',
  };
}

// Keep form names and bounds in the ordinary HTML, including when WebMCP is off.
function attrs(values: Record<string, string | undefined>) {
  return Object.entries(values).flatMap(([key, value]) => value == null ? [] : [key + '="' + escapeHtml(value) + '"']).join(' ');
}

export function productForm(enabled = true, reservedNames: string[] = []) {
  const { form, field } = webMcpForm({
    name: 'add_oat_loaf', description: 'Fill the basket form for review.', enabled, reservedNames,
  });
  const quantity = field('quantity', { title: 'Quantity', description: 'Number of loaves to add.' });
  const sliced = field('sliced', { title: 'Sliced', description: 'Ask us to slice the bread.' });
  return '<form action="/basket" method="post" ' + attrs(form) + '>' +
    '<label>Quantity <input type="number" min="1" max="' + loaf.inventory + '" step="1" required ' + attrs(quantity) + '></label>' +
    '<label><input type="checkbox" ' + attrs(sliced) + '> Sliced</label>' +
    '<button type="submit">Add to basket</button></form>';
}
