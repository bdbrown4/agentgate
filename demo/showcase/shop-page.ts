import { catalogMenuJsonLd, escapeHtml as esc, serializeJsonLd, webMcpForm } from '../../sdks/typescript/src/index.ts';
import type { Product } from './gateway.ts';

const shop = 'Mentor Kitchen Supply';
const requirements = 'Add in-stock items to your cart, enter a sample receipt email and review the total. Choose Place order to confirm. This demo takes no real payment.';
const productLink = (item: Product) => '?product=' + encodeURIComponent(item.id);

// The Node shop serves its own MCP endpoint. Pages links to a separate read-only catalog.
export function catalogMarkdown(products: Product[], target: { mcp: string } | { remoteCatalog: string }): string {
  return [
    '# ' + shop,
    'mcp' in target
      ? `Connect to [MCP](${target.mcp}) or open the [shop](./).`
      : `Connect to the [read-only MCP catalog](${target.remoteCatalog}/mcp) over Streamable HTTP. Open the [browser shop](./) to simulate quotes and orders separately.`,
    '## Before checkout', requirements,
    '## Sample catalog (USD)',
    products.map(p => `- [${p.name}](./${productLink(p)}) — $${p.price.toFixed(2)} / ${p.unit} · ${p.stock} in stock. ${p.blurb}`).join('\n'),
  ].join('\n\n') + '\n';
}

function attributes(values: Record<string, string | undefined>): string {
  return Object.entries(values).map(([name, value]) => `${name}="${esc(value ?? '')}"`).join(' ');
}

function card(p: Product, index: number): string {
  return `<article class="product" data-id="${esc(p.id)}" data-category="${esc(p.category)}">
    <div class="product-tile" aria-hidden="true">
      <img src="${esc(p.image)}" alt="" width="500" height="300" decoding="async" loading="${index < 4 ? 'eager' : 'lazy'}">
    </div>
    <div class="product-body">
      <span class="product-cat">${esc(p.category)}</span>
      <h3>${esc(p.name)}</h3>
      <p class="blurb">${esc(p.blurb)}</p>
      <span class="stock${p.stock <= 10 ? ' low' : ''}">${p.stock} in stock</span>
      <div class="product-foot">
        <span class="price">$${p.price.toFixed(2)}<span> / ${esc(p.unit)}</span></span>
        <button class="btn small" disabled>Add to cart</button>
      </div>
    </div>
  </article>`;
}

export function renderShop(template: string, products: Product[], url: string, links: string): string {
  const menu = catalogMenuJsonLd(
    { name: shop, type: 'Store', description: 'Sample kitchen supplies and simulated checkout.', currency: 'USD', url },
    products.map(p => ({
      sku: p.id, name: p.name, description: p.blurb, image: p.image, url: productLink(p),
      price: p.price.toFixed(2), inventory: p.stock, properties: [{ name: 'Unit', value: p.unit }],
    })), 'Sample catalog',
  );
  const search = webMcpForm({ name: 'filter_catalog', description: 'Filter this sample catalog without changing the cart.' });
  const query = search.field('query', { title: 'Search products', description: 'A product name, category or description.' });
  return template
    .replace('<!-- shop-head -->', () => `${links}\n  <script type="application/ld+json">${serializeJsonLd(menu)}</script>`)
    .replace('data-search-form', () => attributes(search.form))
    .replace('data-search-field', () => attributes(query))
    .replace('<!-- requirements -->', () => esc(requirements))
    .replace('<!-- products -->', () => products.map(card).join('\n'));
}
