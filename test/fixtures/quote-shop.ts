import { createAgentGateway } from '../../src/index.ts';
import type { Principal } from '../../src/index.ts';

export interface Quote {
  id: string;
  owner: string;
  tenant: string;
  total: number;
}

/** Synthetic inventory: two tenants, three customers. */
export const QUOTES: Quote[] = [
  { id: 'q-a1', owner: 'user:a', tenant: 'tenant-a', total: 120 },
  { id: 'q-b1', owner: 'user:b', tenant: 'tenant-a', total: 80 },
  { id: 'q-c1', owner: 'user:c', tenant: 'tenant-b', total: 200 },
];

const TOKENS: Record<string, Principal> = {
  'tok-a': { id: 'user:a', name: 'Ada (customer A)', scopes: ['quotes:read'], anonymous: false, tenant: 'tenant-a' },
  'tok-b': { id: 'user:b', name: 'Bob (customer B)', scopes: ['quotes:read'], anonymous: false, tenant: 'tenant-a' },
  'tok-c': { id: 'user:c', name: 'Cleo (customer C)', scopes: ['quotes:read'], anonymous: false, tenant: 'tenant-b' },
  'tok-op': { id: 'ops:1', name: 'Operator', scopes: ['quotes:read', 'quotes:admin'], anonymous: false, tenant: 'ops' },
};

/**
 * A minimal retailer: one public operation and one customer-owned read,
 * reachable over MCP and A2A. Synthetic accounts only - no real data.
 */
export function makeQuoteShop() {
  const shop = {
    quotes: new Map(QUOTES.map((quote) => [quote.id, { ...quote }])),
    writes: [] as string[],
    gateway: undefined as unknown as ReturnType<typeof createAgentGateway>,
  };

  const canSee = (principal: Principal, quote: Quote): boolean =>
    principal.scopes.includes('quotes:admin') || (quote.owner === principal.id && quote.tenant === principal.tenant);

  const search = {
    name: 'search_quotes',
    description: 'Public: list quote ids for this demo shop.',
    inputSchema: { type: 'object' as const },
    public: true,
    handler: async () => ({ content: [{ type: 'text' as const, text: `quotes: ${[...shop.quotes.keys()].join(',')}` }] }),
  };

  const getQuote = {
    name: 'get_quote',
    description: 'Read one quote. Customers see only their own; operators see all.',
    inputSchema: { type: 'object' as const, properties: { id: { type: 'string' } }, required: ['id'] },
    scopes: ['quotes:read'],
    handler: async ({ id }: { id: string }, ctx: { principal: Principal }) => {
      const quote = shop.quotes.get(id);
      if (!quote || !canSee(ctx.principal, quote)) {
        return { content: [{ type: 'text' as const, text: 'Not found' }], isError: true };
      }
      return { content: [{ type: 'text' as const, text: `quote ${quote.id} total ${quote.total}` }] };
    },
  };

  const gateway = createAgentGateway({
    site: { name: 'Quote Shop', url: 'https://quotes.example' },
    access: { requireExplicitPolicy: true },
    auth: {
      verify: (token) => TOKENS[token],
    },
    mcp: { tools: [search, getQuote] },
    a2a: {
      skills: [{ id: 'quotes', name: 'Quotes', description: 'Read a quote by id.' }],
      onMessage: async (message, ctx) => {
        const text = message.parts.map((part) => part.text ?? '').join(' ').trim();
        const match = /^quote ([\w-]+)$/.exec(text);
        const reply = (body: string) => ({ kind: 'message', role: 'agent', parts: [{ kind: 'text', text: body }], messageId: 'm-reply' });
        if (!match) return reply('say: quote <id>');
        const tool = gateway.registry.tools.get('get_quote')!;
        const decision = gateway.decideToolCall(ctx.principal, tool);
        if (!decision.allowed) return reply(`Forbidden: requires ${decision.requiredScopes.join(', ')}`);
        const result = await tool.handler({ id: match[1] }, { principal: ctx.principal, request: new Request('https://quotes.example/a2a'), signal: ctx.signal });
        return reply(result.content[0]?.text ?? '');
      },
    },
  });
  shop.gateway = gateway;
  return shop;
}
