import type { McpTool } from '../../sdks/typescript/src/index.ts';

export interface Product {
  id: string;
  name: string;
  category: string;
  price: number;
  unit: string;
  stock: number;
  blurb: string;
  image: string;
}

const fixtures: readonly Readonly<Product>[] = [
  { id: 'salt', name: 'Kosher Salt', category: 'Spices', price: 4.99, unit: 'box', stock: 24, blurb: 'Coarse flake salt for finishing and brining.', image: 'img/salt.png' },
  { id: 'pepper', name: 'Black Peppercorns', category: 'Spices', price: 7.49, unit: 'bag', stock: 12, blurb: 'Tellicherry-grade, whole.', image: 'img/pepper.jpg' },
  { id: 'smoked-paprika', name: 'Smoked Paprika', category: 'Spices', price: 6.25, unit: 'tin', stock: 9, blurb: 'Oak-smoked, deep red.', image: 'img/smoked-paprika.jpg' },
  { id: 'olive-oil', name: 'Extra Virgin Olive Oil', category: 'Oils & Vinegars', price: 12.99, unit: 'bottle', stock: 8, blurb: 'First cold press, single origin.', image: 'img/olive-oil.jpg' },
  { id: 'vinegar', name: 'Distilled Vinegar', category: 'Oils & Vinegars', price: 1.99, unit: 'bottle', stock: 20, blurb: 'The workhorse.', image: 'img/vinegar.jpg' },
  { id: 'flour', name: 'All-Purpose Flour', category: 'Baking', price: 3.49, unit: 'bag', stock: 30, blurb: 'Milled in Ohio.', image: 'img/flour.jpg' },
  { id: 'sugar', name: 'Granulated Sugar', category: 'Baking', price: 2.99, unit: 'bag', stock: 18, blurb: 'Fine grain.', image: 'img/sugar.jpg' },
  { id: 'tomato', name: 'Crushed Tomatoes', category: 'Canned Goods', price: 1.79, unit: 'can', stock: 60, blurb: 'San Marzano style.', image: 'img/tomato.jpg' },
  { id: 'beans', name: 'Black Beans', category: 'Canned Goods', price: 1.29, unit: 'can', stock: 48, blurb: 'No salt added.', image: 'img/beans.jpg' },
  { id: 'whisk', name: 'Balloon Whisk', category: 'Tools', price: 9.5, unit: 'each', stock: 15, blurb: 'Stainless, riveted handle.', image: 'img/whisk.jpg' },
  { id: 'board', name: 'Maple Cutting Board', category: 'Tools', price: 34, unit: 'each', stock: 6, blurb: 'End-grain, 12 inch.', image: 'img/board.jpg' },
  { id: 'towels', name: 'Linen Towels (pair)', category: 'Linens', price: 14, unit: 'pair', stock: 22, blurb: 'Half-linen weave, stone.', image: 'img/towels.jpg' },
];

type CatalogProduct = Readonly<Omit<Product, 'image'>>;

// Simulated orders can change only the storefront's copy of each item.
export function createShopProducts(): Product[] {
  return fixtures.map(product => ({ ...product }));
}

// The hosted gateway has no image routes. All remaining fields are scalars.
export const hostedProducts: readonly CatalogProduct[] = Object.freeze(
  fixtures.map(({ image: _image, ...product }) => Object.freeze(product)),
);

export function createCatalogLookups<T extends CatalogProduct>(products: readonly T[]) {
  function searchCatalog(query?: string, maxPrice?: number): T[] {
    const q = String(query ?? '').toLowerCase();
    return products.filter((p) =>
      (!q || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q) || p.blurb.toLowerCase().includes(q)) &&
      (maxPrice === undefined || p.price <= maxPrice));
  }

  function findProduct(id: string): T | undefined {
    return products.find((p) => p.id === id);
  }

  function categoryCounts(): { name: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const p of products) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    return [...counts].map(([name, count]) => ({ name, count }));
  }

  return { searchCatalog, findProduct, categoryCounts };
}

export const money = (n: number) => `$${n.toFixed(2)}`;
export const formatProduct = (p: CatalogProduct): string =>
  `${p.name} (${p.id}) - ${p.category} - ${money(p.price)}/${p.unit} - ${p.stock} in stock`;

const readOnly = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export function createCatalogTools(products: readonly CatalogProduct[]): McpTool[] {
  const { searchCatalog, findProduct, categoryCounts } = createCatalogLookups(products);
  return [
    {
      name: 'search_products',
      public: true,
      annotations: readOnly,
      description: 'Search the catalog by name, category or keyword.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Name, category or keyword fragment.' },
          maxPrice: { type: 'number', description: 'Only products at or below this price.' },
        },
      },
      handler: async ({ query, maxPrice }: { query?: string; maxPrice?: number }) => {
        const hits = searchCatalog(query, maxPrice);
        return {
          content: [{ type: 'text', text: hits.length ? hits.map(formatProduct).join('\n') : 'No products match that search.' }],
          structuredContent: { products: hits },
        };
      },
    },
    {
      name: 'get_product',
      public: true,
      annotations: readOnly,
      description: 'Get one product by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: async ({ id }: { id: string }) => {
        const product = findProduct(id);
        if (!product) return { content: [{ type: 'text', text: `No product with id ${id}.` }], isError: true };
        return { content: [{ type: 'text', text: `${product.name} - ${money(product.price)}/${product.unit}, ${product.stock} in stock.` }], structuredContent: product };
      },
    },
    {
      name: 'list_categories',
      public: true,
      annotations: readOnly,
      description: 'List the catalog categories with product counts.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const categories = categoryCounts();
        return { content: [{ type: 'text', text: categories.map((c) => `${c.name}: ${c.count}`).join('\n') }], structuredContent: { categories } };
      },
    },
  ];
}
