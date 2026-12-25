/**
 * Protected production example - the checklist from T1 applied:
 *
 * 1. Explicit access policy: every tool is public: true or declares scopes;
 *    the gateway refuses to start otherwise.
 * 2. A working identity source: the host verifier turns a session token into
 *    a Principal (id, tenant, scopes). Never trust ids from the request body.
 * 3. Per-call ownership: the handler compares the quote's owner/tenant with
 *    the authenticated principal.
 * 4. Upstream authority for imported operations: an explicit operation
 *    allowlist, per-operation scopes, and host-owned upstream credentials -
 *    the agent's token is never forwarded upstream.
 * 5. Approval for money-moving writes.
 *
 * Synthetic accounts only.
 */
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';
import { importOpenApiTools, type OpenApiDocument } from '../../sdks/typescript/src/importers/openapi.ts';
import type { Principal } from '../../sdks/typescript/src/types.ts';

const TOKENS = new Map<string, Principal>([
  ['cust-a', { id: 'user:a', name: 'Ada', scopes: ['quotes:read'], anonymous: false, tenant: 'tenant-a' }],
  ['ops', { id: 'ops:1', name: 'Operator', scopes: ['quotes:read', 'quotes:admin'], anonymous: false, tenant: 'ops' }],
]);

const QUOTES = new Map([
  ['q-a1', { id: 'q-a1', owner: 'user:a', tenant: 'tenant-a', total: 120 }],
  ['q-c1', { id: 'q-c1', owner: 'user:c', tenant: 'tenant-b', total: 200 }],
]);

/** The upstream credential - supplied by the host, never by the agent. */
declare function crmToken(): string;

// What the upstream CRM exposes. Only the two operations below are imported.
const crm: OpenApiDocument = {
  openapi: '3.0.3',
  info: { title: 'CRM', version: '1.0.0' },
  servers: [{ url: 'https://crm.internal.example/api' }],
  paths: {
    '/quotes/{id}': { get: { operationId: 'getQuote', responses: { '200': { description: 'ok' } } } },
    '/quotes/{id}/refund': { post: { operationId: 'refundQuote', responses: { '200': { description: 'ok' } } } },
    '/admin/wipe': { post: { operationId: 'wipe', responses: { '200': { description: 'ok' } } } },
  },
};

export const gateway = createAgentGateway({
  site: { name: 'Protected Quote Shop', url: 'https://quotes.example' },
  access: { requireExplicitPolicy: true },
  auth: {
    verify: async (token) => TOKENS.get(token),
  },
  approvals: {},
  mcp: {
    tools: [
      {
        name: 'get_quote',
        description: 'Read one quote you own (operators may read any).',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        scopes: ['quotes:read'],
        handler: async ({ id }: { id: string }, ctx) => {
          const quote = QUOTES.get(id);
          const allowed = quote && (ctx.principal.scopes.includes('quotes:admin') || (quote.owner === ctx.principal.id && quote.tenant === ctx.principal.tenant));
          if (!allowed) return { content: [{ type: 'text' as const, text: 'Not found' }], isError: true };
          return { content: [{ type: 'text' as const, text: `quote ${quote.id} total ${quote.total}` }] };
        },
      },
      ...importOpenApiTools({
        document: crm,
        // 4. Explicit allowlist - the document has more operations than we expose.
        filter: (op) => op.operationId === 'getQuote' || op.operationId === 'refundQuote',
        scopes: (op) => (op.operationId === 'refundQuote' ? ['quotes:write'] : ['quotes:read']),
        // Host-owned upstream authority; the caller's token never goes upstream.
        // Wire this to your secret store (vault, env of the host process, ...).
        upstreamAuth: { value: () => crmToken() },
        // Money-moving operation needs a human.
        requireApproval: (op) => op.operationId === 'refundQuote',
        fetch: fetch,
      }),
    ],
  },
});
