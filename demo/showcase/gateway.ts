import {
  createAgentGateway,
  defineConfig,
  MemoryTaskStore,
  type A2ATask,
  type AuditEvent,
} from '../../src/index.ts';
import { ShopBrain, type InferFn, type ToolSpec } from './brain.ts';
import { chatSystem as SHOP_PROMPT } from './prompt.ts';

// ── The shop's data ──────────────────────────────────────────────────
// One in-memory dataset shared by the storefront API and the agent
// surfaces: an agent and a customer see exactly the same catalog.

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

export const products: Product[] = [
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

export interface Order {
  id: string;
  email: string;
  items: { id: string; qty: number }[];
  total: number;
  status: 'processing' | 'packed' | 'shipped' | 'delivered';
  createdAt: string;
  eta: string;
}

export const orders = new Map<string, Order>([
  ['ORD-1001', { id: 'ORD-1001', email: 'chef@kitchen.example', items: [{ id: 'olive-oil', qty: 2 }], total: 25.98, status: 'shipped', createdAt: '2026-12-02', eta: '2026-12-15' }],
  ['ORD-1002', { id: 'ORD-1002', email: 'chef@kitchen.example', items: [{ id: 'flour', qty: 4 }], total: 13.96, status: 'processing', createdAt: '2026-12-08', eta: '2026-12-18' }],
]);

let orderCounter = 1002;
export function placeOrder(email: string, items: { id: string; qty: number }[]): Order | { error: string } {
  const lines = items.map((item) => ({ item, product: products.find((p) => p.id === item.id) }));
  for (const { item, product } of lines) {
    if (!product) return { error: `Unknown product ${item.id}.` };
    if (!(item.qty > 0)) return { error: `Quantity for ${product.name} must be positive.` };
    if (product.stock < item.qty) return { error: `Only ${product.stock} of ${product.name} left.` };
  }
  let total = 0;
  for (const { item, product } of lines) {
    product!.stock -= item.qty;
    total += product!.price * item.qty;
  }
  const id = `ORD-${++orderCounter}`;
  const order: Order = {
    id,
    email,
    items,
    total: Math.round(total * 100) / 100,
    status: 'processing',
    createdAt: new Date().toISOString().slice(0, 10),
    eta: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
  };
  orders.set(id, order);
  return order;
}

const money = (n: number) => `$${n.toFixed(2)}`;

// ── Audit trail ─────────────────────────────────────────────────────
// The gateway emits structured events for every request, tool call and
// A2A message. The app keeps the last few hundred and live-streams new
// ones to the console page.

export const auditEvents: AuditEvent[] = [];
const auditListeners = new Set<(event: AuditEvent) => void>();

export function subscribeAudit(listener: (event: AuditEvent) => void): () => void {
  auditListeners.add(listener);
  return () => auditListeners.delete(listener);
}

function recordAudit(event: AuditEvent): void {
  auditEvents.push(event);
  if (auditEvents.length > 300) auditEvents.shift();
  for (const listener of auditListeners) listener(event);
}

// ── Tasks ───────────────────────────────────────────────────────────
// A2A tasks persist here, so a task started over one call can be polled
// or canceled from another.

export const taskStore = new MemoryTaskStore();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isTerminal = (task: A2ATask) => ['completed', 'canceled', 'failed', 'rejected'].includes(task.status.state);

/** Advance a restock report through its steps, honoring cancellation. */
async function runRestockReport(id: string, threshold: number): Promise<void> {
  const steps = [
    ['working', 'Reading the catalog...'],
    ['working', 'Comparing stock against the threshold...'],
    ['working', 'Drafting the report...'],
  ] as const;
  for (const [state, note] of steps) {
    await sleep(900);
    const task = await taskStore.get(id);
    if (!task || task.status.state === 'canceled') return;
    await taskStore.set({ ...task, status: { state, timestamp: new Date().toISOString(), message: { kind: 'text', text: note } } });
  }
  const task = await taskStore.get(id);
  if (!task || task.status.state === 'canceled') return;
  const low = products.filter((p) => p.stock <= threshold);
  await taskStore.set({
    ...task,
    status: { state: 'completed', timestamp: new Date().toISOString(), message: { kind: 'text', text: 'Report ready.' } },
    artifacts: [{
      name: 'restock-report.json',
      parts: [{ kind: 'data', data: { threshold, generatedAt: new Date().toISOString(), lowStock: low.map((p) => ({ id: p.id, name: p.name, stock: p.stock })) } }],
    }],
  });
}

/** Follow a task in the store, yielding its state changes as they land. */
async function* followTask(id: string): AsyncGenerator<unknown> {
  let signature = '';
  for (let i = 0; i < 200; i++) {
    const task = await taskStore.get(id);
    if (!task) return;
    const next = `${task.status.state}:${task.status.timestamp}`;
    if (next !== signature) {
      const first = signature === '';
      signature = next;
      yield first ? task : { kind: 'status-update', taskId: id, status: task.status, final: isTerminal(task) };
      if (isTerminal(task)) return;
    }
    await sleep(150);
  }
}

const quotes = new Map<string, { lines: string[]; total: number }>();
let quoteCounter = 0;

// ── The chat agent's brain ──────────────────────────────────────────
// The A2A chat runs a real tool-using model when an inference client is
// configured - on the server from SUBQ_API_KEY, on the static build from
// the visitor's own key - and falls back to keyword matching when not.

export function searchCatalog(query?: string, maxPrice?: number): Product[] {
  const q = String(query ?? '').toLowerCase();
  return products.filter((p) =>
    (!q || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q) || p.blurb.toLowerCase().includes(q)) &&
    (maxPrice === undefined || p.price <= maxPrice));
}

export function findProduct(id: string): Product | undefined {
  return products.find((p) => p.id === id);
}

export function categoryCounts(): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const p of products) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

const formatProduct = (p: Product): string =>
  `${p.name} (${p.id}) - ${p.category} - ${money(p.price)}/${p.unit} - ${p.stock} in stock`;

const chatTools: ToolSpec[] = [
  {
    name: 'search_products',
    description: 'Search the catalog by name, category or keyword. Use it for anything about what the shop carries.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, maxPrice: { type: 'number' } } },
    run: async (args) => {
      const hits = searchCatalog(args.query as string | undefined, args.maxPrice as number | undefined);
      return hits.length ? hits.map(formatProduct).join('\n') : 'No products match that search.';
    },
  },
  {
    name: 'get_product',
    description: 'Get one product by id when you know the exact id.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (args) => {
      const product = findProduct(String(args.id ?? ''));
      return product ? formatProduct(product) : `No product with id ${String(args.id)}.`;
    },
  },
  {
    name: 'list_categories',
    description: 'List the catalog categories with product counts.',
    parameters: { type: 'object', properties: {} },
    run: async () => categoryCounts().map((c) => `${c.name}: ${c.count}`).join('\n'),
  },
];

const chatSystem = SHOP_PROMPT;

let chatBrain: ShopBrain | null = null;

/** Turn the smart chat on (with an inference client) or off (keyword mode). */
export function configureChat(infer: InferFn | null): void {
  chatBrain = infer
    ? new ShopBrain({ infer, tools: chatTools, system: chatSystem, rateLimit: { windowMs: 60_000, max: 8 } })
    : null;
}

export function chatEnabled(): boolean {
  return chatBrain !== null;
}

export function chatLimit(): ReturnType<ShopBrain['limit']> | null {
  return chatBrain?.limit() ?? null;
}

const quoteRequest = /\bquotes?\b/i;
const quoteGuidance = 'Review your items in the Agent Console, then run the quote tool with the demo operator role. This chat cannot create a quote or place an order.';

/** The no-model fallback: prefer product names, then try category keywords. */
export function keywordReply(text: string): string {
  if (quoteRequest.test(text)) return quoteGuidance;
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && w !== 'can');
  const matches = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).some(part => words.some(w => part.startsWith(w)));
  const named = products.filter(p => matches(p.name));
  const hits = named.length ? named : products.filter(p => matches(p.category));
  return hits.length
    ? hits.map((p) => `${p.name} · ${money(p.price)}/${p.unit} · ${p.stock} in stock`).join('\n')
    : 'No catalog match. Try a product name like “olive oil”, a category like “spices” or /report for a restock report.';
}

/**
 * Answer one chat turn, reporting partial text as it arrives. With the
 * smart chat configured this streams model tokens; in keyword mode the
 * whole reply is reported in one call. Returns the final text.
 */
export async function streamChat(contextId: string, text: string, onToken?: (token: string) => void): Promise<string> {
  if (chatBrain && !quoteRequest.test(text)) {
    const reply = await chatBrain.reply(contextId, text, onToken);
    return reply.text;
  }
  const reply = keywordReply(text);
  onToken?.(reply);
  return reply;
}

// ── The gateway ─────────────────────────────────────────────────────

export const browserOrigin = 'https://shop.example.invalid';

export const createShopGateway = (url: string) => createAgentGateway(
  defineConfig({
    site: {
      name: 'Mentor Kitchen Supply',
      url,
      description: 'Commercial kitchen supplies for restaurants in Northeast Ohio, with an agent-ready storefront.',
    },
    auth: {
      // The storefront agent is public; keys unlock the write tools.
      required: false,
      keys: [
        { key: 'shop-public-key', name: 'shop-public', scopes: ['catalog:read'] },
        { key: 'shop-operator-key', name: 'shop-operator', scopes: ['catalog:read', 'quotes:write', 'orders:read'] },
      ],
      oauth: {},
    },
    rateLimit: { windowMs: 10_000, max: 40 },
    cors: { origins: ['*'] },
    onEvent: recordAudit,
    mcp: {
      serverInfo: { name: 'mentor-kitchen', version: '2.0.0' },
      tools: [
        {
          name: 'search_products',
          public: true,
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
          description: 'List the catalog categories with product counts.',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => {
            const categories = categoryCounts();
            return { content: [{ type: 'text', text: categories.map((c) => `${c.name}: ${c.count}`).join('\n') }], structuredContent: { categories } };
          },
        },
        {
          name: 'restock_forecast',
          public: true,
          description: 'Slow tool: walks the catalog and reports what needs restocking. Streams progress when the client asks for it.',
          inputSchema: {
            type: 'object',
            properties: { threshold: { type: 'number', description: 'Low-stock threshold. Default 10.' } },
          },
          handler: async ({ threshold }: { threshold?: number }, ctx) => {
            const limit = threshold ?? 10;
            ctx.progress?.(1, 3, 'Reading catalog');
            await sleep(700);
            ctx.progress?.(2, 3, 'Checking stock levels');
            await sleep(700);
            const low = products.filter((p) => p.stock <= limit);
            ctx.progress?.(3, 3, 'Done');
            return {
              content: [{ type: 'text', text: low.length ? low.map((p) => `${p.name}: ${p.stock} left`).join('\n') : 'Everything is well stocked.' }],
              structuredContent: { threshold: limit, lowStock: low.map((p) => ({ id: p.id, name: p.name, stock: p.stock })) },
            };
          },
        },
        {
          name: 'order_status',
          description: 'Check the status of an order. Requires scope orders:read.',
          inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
          scopes: ['orders:read'],
          handler: async ({ orderId }: { orderId: string }) => {
            const order = orders.get(orderId);
            if (!order) return { content: [{ type: 'text', text: `No order ${orderId}.` }], isError: true };
            const { email: _omit, ...publicOrder } = order;
            return {
              content: [{ type: 'text', text: `${order.id}: ${order.status}, ETA ${order.eta}, total ${money(order.total)}.` }],
              structuredContent: publicOrder,
            };
          },
        },
        {
          name: 'create_quote',
          description: 'Create a quote for a list of items. Requires scope quotes:write.',
          inputSchema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: { type: 'object', properties: { id: { type: 'string' }, qty: { type: 'number' } }, required: ['id', 'qty'] },
              },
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
              total += product.price * item.qty;
              lines.push(`${item.qty} x ${product.name} = ${money(product.price * item.qty)}`);
            }
            const id = `Q-${++quoteCounter}`;
            quotes.set(id, { lines, total });
            return { content: [{ type: 'text', text: `Quote ${id}: ${lines.join('; ')} - total ${money(total)}.` }], structuredContent: { quoteId: id, lines, total } };
          },
        },
      ],
      resources: [
        {
          uri: 'catalog://products.json',
          name: 'Product catalog',
          description: 'Every product with price, unit and stock.',
          mimeType: 'application/json',
          read: () => ({ contents: [{ uri: 'catalog://products.json', mimeType: 'application/json', text: JSON.stringify(products, null, 2) }] }),
        },
        {
          uri: 'store://hours',
          name: 'Store hours',
          description: 'When the shop is open.',
          mimeType: 'text/plain',
          read: () => ({ contents: [{ uri: 'store://hours', mimeType: 'text/plain', text: 'Mon-Fri 8am-6pm, Sat 9am-4pm, closed Sunday. (Mentor, OH)' }] }),
        },
      ],
      prompts: [
        {
          name: 'restock_advice',
          description: 'Ask the agent what to restock first.',
          arguments: [{ name: 'threshold', description: 'Low-stock threshold', required: false }],
          get: ({ threshold }: Record<string, string>) => ({
            messages: [{
              role: 'user',
              content: { type: 'text', text: `Which products should I restock first? Treat anything with ${threshold ?? 10} or fewer units as low.` },
            }],
          }),
        },
        {
          name: 'gift_bundle',
          description: 'Build a gift bundle for a budget.',
          arguments: [{ name: 'budget', description: 'Budget in dollars', required: true }],
          get: ({ budget }: Record<string, string>) => ({
            messages: [{
              role: 'user',
              content: { type: 'text', text: `Put together a kitchen gift bundle for under $${budget ?? 50}.` },
            }],
          }),
        },
      ],
    },
    a2a: {
      store: taskStore,
      skills: [
        { id: 'catalog-lookup', name: 'Catalog lookup', description: 'Look up prices and stock by product or category keyword.', tags: ['products', 'inventory'], examples: ['Do you have olive oil?', 'Spices'] },
        { id: 'restock-report', name: 'Restock report', description: 'Stream or persist a restock report task that reads the live catalog.', tags: ['inventory', 'tasks'], examples: ['/report', '/report 20'] },
      ],
      onMessage: async (message) => {
        const text = message.parts.filter((p) => p.kind === 'text').map((p) => p.text ?? '').join(' ').trim();

        // A long, persisted, streamable task: /report [threshold]
        if (text.toLowerCase().startsWith('/report')) {
          const threshold = Number(text.split(/\s+/)[1]) || 10;
          const id = crypto.randomUUID();
          const task: A2ATask = {
            kind: 'task',
            id,
            contextId: crypto.randomUUID(),
            status: { state: 'submitted', timestamp: new Date().toISOString(), message: { kind: 'text', text: `Restock report (threshold ${threshold})` } },
            history: [message],
          };
          await taskStore.set(task);
          void runRestockReport(id, threshold);
          // The task itself is async-iterable: message/send gets the task
          // snapshot (persisted, pollable), message/stream follows it live.
          return Object.assign(task, { [Symbol.asyncIterator]: () => followTask(id) });
        }

        // No shared fallback: a client that omits contextId gets its own
        // conversation instead of joining everyone else's.
        const contextId = (message as { contextId?: string }).contextId ?? crypto.randomUUID();
        const reply = await streamChat(contextId, text);
        return { kind: 'message', messageId: crypto.randomUUID(), role: 'agent', parts: [{ kind: 'text', text: reply }] };
      },
    },
  }),
);

export const gateway = createShopGateway(
  typeof location === 'undefined' ? 'http://localhost:' + Number(process.env.PORT ?? 8789) : browserOrigin,
);
