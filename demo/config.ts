import { createAgentGateway } from '../sdks/typescript/src/index.ts';

// A tiny in-memory store so the demo needs no database.
const products = [
  { id: 'salt', name: 'Kosher Salt', category: 'Spices', price: 4.99, unit: 'box', stock: 24 },
  { id: 'pepper', name: 'Black Peppercorns', category: 'Spices', price: 7.49, unit: 'bag', stock: 12 },
  { id: 'olive-oil', name: 'Extra Virgin Olive Oil', category: 'Oils & Vinegars', price: 12.99, unit: 'bottle', stock: 8 },
  { id: 'flour', name: 'All-Purpose Flour', category: 'Baking', price: 3.49, unit: 'bag', stock: 30 },
  { id: 'sugar', name: 'Granulated Sugar', category: 'Baking', price: 2.99, unit: 'bag', stock: 18 },
  { id: 'tomato', name: 'Crushed Tomatoes', category: 'Canned Goods', price: 1.79, unit: 'can', stock: 60 },
  { id: 'beans', name: 'Black Beans', category: 'Canned Goods', price: 1.29, unit: 'can', stock: 48 },
  { id: 'vinegar', name: 'Distilled Vinegar', category: 'Oils & Vinegars', price: 1.99, unit: 'bottle', stock: 20 },
];

const orders = new Map([
  ['ORD-1001', { status: 'shipped', carrier: 'UPS', eta: '2026-12-15' }],
  ['ORD-1002', { status: 'processing', carrier: null, eta: '2026-12-18' }],
]);

let quoteCounter = 0;
const quotes = new Map<string, { lines: string[]; total: number }>();

const money = (n: number) => `$${n.toFixed(2)}`;

export const gateway = createAgentGateway({
  site: {
    name: 'Mentor Kitchen Supply',
    url: 'http://localhost:8787',
    description: 'Commercial kitchen supplies for restaurants in Northeast Ohio.',
  },
  auth: { required: false, keys: [{ key: 'demo-key', name: 'demo', scopes: ['*'] }] },
  mcp: {
    serverInfo: { name: 'mentor-kitchen', version: '1.0.0' },
    tools: [
      {
        name: 'search_products',
        public: true,
        description: 'Search the product catalog by name or category.',
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Name or category fragment.' } }, required: ['query'] },
        handler: async ({ query }: { query: string }) => {
          const q = String(query ?? '').toLowerCase();
          const hits = products.filter((p) => p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q));
          return {
            content: [{
              type: 'text',
              text: hits.length
                ? hits.map((p) => `${p.name} (${p.id}) - ${p.category} - ${money(p.price)}/${p.unit} - ${p.stock} in stock`).join('\n')
                : 'No products match that search.',
            }],
            structuredContent: { products: hits },
          };
        },
      },
      {
        name: 'get_product',
        public: true,
        description: 'Get one product by id.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        handler: async ({ id }: { id: string }) => {
          const product = products.find((p) => p.id === id);
          if (!product) return { content: [{ type: 'text', text: `No product with id ${id}.` }], isError: true };
          return { content: [{ type: 'text', text: `${product.name} - ${money(product.price)}/${product.unit}, ${product.stock} in stock.` }], structuredContent: product };
        },
      },
      {
        name: 'create_quote',
        description: 'Create a quote for a list of items. Requires scope quotes:write.',
        inputSchema: {
          type: 'object',
          properties: {
            items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, qty: { type: 'number' } }, required: ['id', 'qty'] } },
          },
          required: ['items'],
        },
        scopes: ['quotes:write'],
        handler: async ({ items }: { items: { id: string; qty: number }[] }) => {
          const lines: string[] = [];
          let total = 0;
          for (const item of items ?? []) {
            const product = products.find((p) => p.id === item.id);
            if (!product) return { content: [{ type: 'text', text: `Unknown product ${item.id}.` }], isError: true };
            if (!(item.qty > 0)) return { content: [{ type: 'text', text: `Quantity for ${product.name} must be positive.` }], isError: true };
            const lineTotal = product.price * item.qty;
            total += lineTotal;
            lines.push(`${item.qty} x ${product.name} = ${money(lineTotal)}`);
          }
          const id = `Q-${++quoteCounter}`;
          quotes.set(id, { lines, total });
          return { content: [{ type: 'text', text: `Quote ${id}: ${lines.join('; ')} - total ${money(total)}.` }], structuredContent: { quoteId: id, lines, total } };
        },
      },
      {
        name: 'order_status',
        public: true,
        description: 'Check the status of an existing order.',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        handler: async ({ orderId }: { orderId: string }) => {
          const order = orders.get(orderId);
          if (!order) return { content: [{ type: 'text', text: `No order ${orderId}.` }], isError: true };
          return { content: [{ type: 'text', text: `${orderId}: ${order.status}${order.carrier ? ` via ${order.carrier}` : ''}, ETA ${order.eta}.` }] };
        },
      },
    ],
  },
  a2a: {
    skills: [
      { id: 'catalog-lookup', name: 'Catalog lookup', description: 'Answer questions about products, stock and pricing.', tags: ['products', 'inventory'] },
      { id: 'quote', name: 'Request a quote', description: 'Prepare a quote for a list of items.', tags: ['sales'] },
    ],
    onMessage: async (message) => {
      const text = message.parts.filter((p) => p.kind === 'text').map((p) => p.text ?? '').join(' ').trim();
      const words = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const hits = products.filter((p) => words.some((w) => p.name.toLowerCase().includes(w) || p.category.toLowerCase().includes(w)));
      const reply = hits.length
        ? `Yes - we carry ${hits.map((p) => `${p.name} (${money(p.price)}/${p.unit}, ${p.stock} in stock)`).join('; ')}. Ask for a quote if you want one.`
        : 'I could not find that in the catalog. I can look up products or prepare a quote - try "Do you have olive oil?"';
      return { kind: 'message', messageId: crypto.randomUUID(), role: 'agent', parts: [{ kind: 'text', text: reply }] };
    },
  },
});
