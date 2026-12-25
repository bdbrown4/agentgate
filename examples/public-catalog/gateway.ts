/**
 * Public catalog: everything here is safe for anyone - one public search
 * operation, no authentication, no private tool details in discovery.
 *
 *   createAgentGateway({ ... })  ->  /mcp, /a2a, /llms.txt, /.well-known/*
 */
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';

const products = [
  { id: 'salt', name: 'Kosher Salt', price: 4.99, image: '/catalog/salt.jpg' },
  { id: 'pepper', name: 'Black Peppercorns', price: 7.49, image: '/catalog/pepper.jpg' },
];

export const gateway = createAgentGateway({
  site: { name: 'Public Catalog', url: 'https://catalog.example', description: 'Browse a small product catalog.' },
  mcp: {
    tools: [
      {
        name: 'search_products',
        description: 'Search the catalog by name.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        public: true,
        outputSchema: {
          type: 'object', required: ['products'], additionalProperties: false,
          properties: {
            products: { type: 'array', items: {
              type: 'object', required: ['id', 'name', 'price', 'image'], additionalProperties: false,
              properties: {
                id: { type: 'string' }, name: { type: 'string' }, price: { type: 'number' },
                image: { type: 'string', 'x-agentgate-compact': 'omit' },
              },
            } },
          },
        },
        handler: async ({ query }: { query: string }) => {
          const q = String(query ?? '').toLowerCase();
          const hits = products.filter((p) => p.name.toLowerCase().includes(q));
          return {
            content: [{ type: 'text' as const, text: hits.length ? hits.map((p) => `${p.name} $${p.price}`).join('\n') : 'No matches.' }],
            structuredContent: { products: hits },
          };
        },
      },
    ],
  },
  a2a: {
    skills: [{ id: 'catalog', name: 'Catalog', description: 'Look up products.' }],
    onMessage: (message) => {
      const text = message.parts.map((p) => p.text ?? '').join(' ');
      return { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: `Catalog answer for: ${text}` }] };
    },
  },
});
