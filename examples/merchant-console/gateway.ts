/**
 * The merchant console's gateway: one AgentGate instance serving the
 * assistant connection over MCP, with permissions enforced server-side.
 *
 * Two connectors (catalog, calendar) are separate tools with separate
 * scopes. A connection is a synthetic assistant identity; revoking it
 * takes effect on the very next request because the token lookup reads
 * the live connection record.
 */
import { randomUUID } from 'node:crypto';

import { createAgentGateway, MemoryStore } from '../../sdks/typescript/src/index.ts';
import { catalog, draftQuote, searchCatalog, slotsFor } from './data.ts';

export type Connection = {
  id: string;
  token: string;
  assistantName: string;
  scopes: string[];
  status: 'active' | 'revoked';
  createdAt: string;
  revokedAt?: string;
};

export type ConsoleState = {
  connections: Map<string, Connection>;
  /** Orders created once a quote was approved - the receipt trail. */
  orders: Map<string, { id: string; connectionId: string; productId: string; quantity: number; total: number; createdAt: string }>;
  /** Approval ids waiting for a decision, per connection. */
  pending: Map<string, Set<string>>;
  /** Everything the assistant did, for the "delete history" control. */
  history: { id: string; at: string; connectionId: string; text: string }[];
};

export const createConsoleState = (): ConsoleState => ({
  connections: new Map(),
  orders: new Map(),
  pending: new Map(),
  history: [],
});

export const GRANTABLE = ['catalog:read', 'calendar:read', 'quotes:read'] as const;

export const createConsoleGateway = (state: ConsoleState = createConsoleState()) => {
  const store = new MemoryStore();
  const byToken = () =>
    [...state.connections.values()].filter((c) => c.status === 'active');

  const gateway = createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: 'http://127.0.0.1:3400' },
    state: store,
    auth: {
      // The token is the connection's bearer token; the principal is the
      // assistant connection, and its scopes are what the merchant granted.
      verify: async (token: string) => {
        const connection = byToken().find((c) => c.token === token);
        if (!connection) return undefined;
        return {
          id: connection.id,
          name: connection.assistantName,
          scopes: connection.scopes,
          anonymous: false,
        };
      },
    },
    access: { requireExplicitPolicy: true },
    mcp: {
      tools: [
        {
          name: 'catalog_search',
          description: 'Search the kitchen supply catalog',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', description: 'What to look for' } },
          },
          scopes: ['catalog:read'],
          handler: ({ query }: { query?: string }) => ({
            content: [{ type: 'text', text: JSON.stringify(searchCatalog(query ?? ''), null, 2) }],
          }),
        },
        {
          name: 'calendar_availability',
          description: 'Show consultation slots for a date',
          inputSchema: {
            type: 'object',
            properties: { date: { type: 'string', description: 'YYYY-MM-DD' } },
            required: ['date'],
          },
          scopes: ['calendar:read'],
          handler: ({ date }: { date: string }) => ({
            content: [{ type: 'text', text: JSON.stringify({ date, slots: slotsFor(date) }) }],
          }),
        },
        {
          name: 'quote_preview',
          description: 'Preview a draft quote without ordering anything',
          inputSchema: {
            type: 'object',
            properties: {
              productId: { type: 'string' },
              quantity: { type: 'number', minimum: 1 },
            },
            required: ['productId', 'quantity'],
          },
          scopes: ['quotes:read'],
          handler: ({ productId, quantity }: { productId: string; quantity: number }) => {
            const draft = draftQuote(productId, quantity);
            if (!draft) {
              return { isError: true, content: [{ type: 'text', text: 'No stock for that quantity.' }] };
            }
            return { content: [{ type: 'text', text: JSON.stringify(draft) }], structuredContent: { draft } };
          },
        },
        {
          name: 'quote_submit',
          description: 'Submit the quote for the merchant to approve - creates a real order',
          inputSchema: {
            type: 'object',
            properties: {
              productId: { type: 'string' },
              quantity: { type: 'number', minimum: 1 },
            },
            required: ['productId', 'quantity'],
          },
          scopes: ['quotes:read'],
          requiresApproval: true,
          handler: ({ productId, quantity }: { productId: string; quantity: number }, ctx: { principal: { id: string } }) => {
            const draft = draftQuote(productId, quantity);
            if (!draft) {
              return { isError: true, content: [{ type: 'text', text: 'No stock for that quantity.' }] };
            }
            const order = {
              id: `order-${state.orders.size + 1}`,
              connectionId: ctx.principal.id,
              productId,
              quantity,
              total: draft.total,
              createdAt: new Date().toISOString(),
            };
            state.orders.set(order.id, order);
            return { content: [{ type: 'text', text: JSON.stringify({ order, receipt: `Receipt for ${order.id}: ${draft.quantity} x ${draft.productName} = $${draft.total}` }) }] };
          },
        },
      ],
    },
    approvals: {
      require: ['quote_submit'],
      separateRequester: true,
      ttlMs: 15 * 60_000,
      onRequest: () => {},
    },
  });

  /** Called from the console after a human approves - the host owns identity. */
  const decidedBy = (connectionId: string) => {
    const connection = state.connections.get(connectionId);
    return { id: 'user-sam', name: 'Sam Rivera', tenant: connection?.id };
  };

  const connect = (assistantName: string, scopes: string[]): Connection => {
    const connection: Connection = {
      id: `conn-${randomUUID().slice(0, 8)}`,
      token: `tok-${randomUUID()}`,
      assistantName,
      scopes,
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    state.connections.set(connection.id, connection);
    return connection;
  };

  const revoke = async (connectionId: string) => {
    const connection = state.connections.get(connectionId);
    if (!connection) return false;
    connection.status = 'revoked';
    connection.revokedAt = new Date().toISOString();
    // Pending decisions for the revoked connection die with it.
    for (const approvalId of state.pending.get(connectionId) ?? []) {
      await gateway.approvals?.revoke(approvalId);
    }
    state.pending.delete(connectionId);
    return true;
  };

  /** Remember a pending approval so revocation can kill it. */
  const notePending = (connectionId: string, approvalId: string) => {
    const set = state.pending.get(connectionId) ?? new Set<string>();
    set.add(approvalId);
    state.pending.set(connectionId, set);
  };

  const deleteHistory = () => {
    state.history.length = 0;
  };

  const recordHistory = (connectionId: string, text: string) => {
    state.history.push({ id: `h-${state.history.length + 1}`, at: new Date().toISOString(), connectionId, text });
  };

  return {
    gateway,
    state,
    store,
    connect,
    revoke,
    notePending,
    deleteHistory,
    recordHistory,
    decidedBy,
    catalog,
  };
};

export type ConsoleGateway = ReturnType<typeof createConsoleGateway>;
