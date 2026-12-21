import { createAgentGateway } from '../gateway.ts';
import type { McpTool } from '../surfaces/mcp.ts';
import type { AuthOptions } from '../types.ts';
import type { JsonSchema } from '../validate.ts';
import { catalogSchemas, runCatalog, UcpCatalogError, type UcpCatalog } from './catalog.ts';
import { commerceOperations, type UcpCommerce } from './commerce.ts';
import { UcpError, type Operation, type OperationInput } from './operations.ts';
import { pinPlatforms, profile, publicHandlers, record, siteOrigin, type UcpPaymentHandlers, UCP_VERSION } from './profiles.ts';

export { UCP_VERSION, ucpCatalogPlatform } from './profiles.ts';
export type { UcpPaymentHandlers } from './profiles.ts';
export { UcpError } from './operations.ts';
export type { UcpCatalog, UcpCatalogProduct, UcpCatalogVariant } from './catalog.ts';
export type { UcpCommerce, UcpCommerceContext, UcpCommerceRequest, UcpCommerceMutation, UcpReplayKey } from './commerce.ts';

/** Select the site, pinned platforms and merchant handlers for a dedicated UCP gateway. */
export interface UcpOptions {
  site: string;
  /** Trusted snapshots indexed by exact platform profile URL. No remote fetch. */
  platforms: Readonly<Record<string, unknown>>;
  catalog?: UcpCatalog;
  commerce?: UcpCommerce;
  /** Merchant-approved public descriptors for checkout. Never pass API keys or settlement secrets. */
  paymentHandlers?: UcpPaymentHandlers;
  /** Optional transport guard in addition to per-operation commerce authorization. */
  mcpAuth?: Pick<AuthOptions, 'verify' | 'keys' | 'authenticators' | 'required'>;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const empty = new Uint8Array();
const maxBytes = 256 * 1024;
const bad = () => new UcpError(400, 'invalid_request', 'Invalid UCP request');

async function bytes(request: Request) {
  if (!request.body) return empty;
  const tooLarge = new UcpError(413, 'request_too_large', 'UCP body exceeds 256 KiB');
  if (Number(request.headers.get('content-length')) > maxBytes) throw tooLarge;
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge;
      }
      if (value.length) parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { data.set(part, offset); offset += part.length; }
  return data;
}

function jsonBody(data: Uint8Array) {
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (record(body)) return body;
  } catch { /* do not reflect invalid input */ }
  throw bad();
}

function failure(error: unknown) {
  const e = error instanceof UcpError || error instanceof UcpCatalogError
    ? error : new UcpError(500, 'internal_error', 'Internal error');
  const data = {
    ucp: { version: UCP_VERSION, status: 'error' },
    messages: [{ type: 'error', code: e.code, severity: 'unrecoverable', content: e.message }],
  };
  return { status: e.status, data, message: e.message };
}

function reply(body: unknown, status = 200, allow?: string) {
  return Response.json(body, { status, headers: { 'cache-control': 'private, no-store', ...(allow && { allow }) } });
}

function catalogOperations(catalog: UcpCatalog): Operation[] {
  const paths = { search_catalog: 'search', lookup_catalog: 'lookup', get_product: 'product' };
  return (Object.keys(paths) as (keyof typeof paths)[]).map(name => ({
    name, method: 'POST', path: '/catalog/' + paths[name], mutation: false, body: 'catalog',
    capability: name === 'search_catalog' ? 'catalog.search' : 'catalog.lookup',
    schema: catalogSchemas[name],
    run: ({ body, signal }) => runCatalog(catalog, name, body, signal),
  }));
}

function argumentsSchema(op: Operation): McpTool['inputSchema'] {
  const properties: Record<string, JsonSchema> = {
    meta: {
      type: 'object', required: ['ucp-agent', ...(op.mutation ? ['idempotency-key'] : [])],
      properties: {
        'ucp-agent': { type: 'object', properties: { profile: { type: 'string' } }, required: ['profile'] },
        'idempotency-key': { type: 'string', format: 'uuid' },
      },
    },
  };
  if (op.body) properties[op.body] = op.schema ?? { type: 'object' };
  if (op.path.includes('{id}')) properties.id = { type: 'string', minLength: 1, maxLength: 256 };
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

/** Experimental, version-pinned UCP shopping routes, isolated from the application's regular MCP tools. */
export function createUcpGateway(options: UcpOptions) {
  const site = siteOrigin(options.site);
  if (options.paymentHandlers && !options.commerce?.checkout) throw new TypeError('Payment handlers require checkout');
  const handlers = publicHandlers(options.paymentHandlers ?? {});
  const negotiate = pinPlatforms(options.platforms, handlers);
  const operations = [
    ...(options.catalog ? catalogOperations(options.catalog) : []),
    ...(options.commerce ? commerceOperations(options.commerce) : []),
  ];
  if (!operations.length) throw new TypeError('Configure a UCP catalog or commerce handlers');
  const business = profile(operations.map(o => o.capability), site);
  business.ucp.payment_handlers = handlers;
  const document = JSON.stringify(business);
  const raw = new WeakMap<Request, Uint8Array>();
  async function execute(op: Operation, input: OperationInput) {
    const ucp = negotiate(input.platform, input.transport, op);
    if (op.capability === 'checkout' && record(input.body.payment) && Array.isArray(input.body.payment.instruments)) {
      const allowed = new Set(Object.values(ucp.payment_handlers ?? {}).flat().map(h => h.id));
      for (const instrument of input.body.payment.instruments) {
        if (!record(instrument) || typeof instrument.handler_id !== 'string' || !allowed.has(instrument.handler_id)) {
          throw new UcpError(400, 'payment_handler_unsupported', 'No matching payment handler');
        }
      }
    }
    if (op.mutation && !uuid.test(input.idempotencyKey ?? '')) throw bad();
    if (op.path.includes('{id}') && (!input.id || !/^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]{0,255}$/.test(input.id))) throw bad();
    input.signal.throwIfAborted();
    const data = await op.run(input);
    return { ...data, ucp };
  }
  const tools: McpTool[] = operations.map(op => ({
    name: op.name, description: 'UCP shopping: ' + op.name.replaceAll('_', ' ') + '. Supply the platform profile in meta.',
    public: true, inputSchema: argumentsSchema(op),
    annotations: { readOnlyHint: !op.mutation, destructiveHint: op.mutation, idempotentHint: !op.mutation, openWorldHint: true },
    async handler(args, ctx) {
      try {
        const meta = args.meta;
        const body = op.body ? args[op.body] : {};
        const rawBody = raw.get(ctx.request);
        if (!rawBody || !record(body) || !record(meta) || !record(meta['ucp-agent']) || typeof meta['ucp-agent'].profile !== 'string') throw bad();
        const data = await execute(op, {
          transport: 'mcp', platform: meta['ucp-agent'].profile, request: ctx.request, rawBody,
          signal: ctx.signal, body, id: typeof args.id === 'string' ? args.id : undefined,
          idempotencyKey: typeof meta['idempotency-key'] === 'string' ? meta['idempotency-key'] : undefined,
        });
        return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
      } catch (error) {
        const { status, data, message } = failure(error);
        if (status === 200) return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
        return { content: [], error: { code: status >= 500 ? -32603 : -32602, message, data } };
      }
    },
  }));
  const mcp = createAgentGateway({
    site: { url: site, name: 'UCP shopping' }, basePath: '/ucp', auth: options.mcpAuth,
    surfaces: { aiCatalog: false, a2a: false, llmsTxt: false },
    mcp: { tools, instructions: 'Use the pinned UCP version ' + UCP_VERSION + '. See ' + site + '/.well-known/ucp.' },
  });
  const routes = operations.map(op => ({ op, pattern: new RegExp('^/ucp' + op.path.replace('{id}', '([^/]+)') + '$') }));
  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const host = request.headers.get('host');
      if (url.origin !== site || (host !== null && host.toLowerCase() !== url.host)) return reply({ error: 'forbidden' }, 403);
      if (url.pathname === '/.well-known/ucp') {
        if (!['GET', 'HEAD'].includes(request.method)) return reply({ error: 'method_not_allowed' }, 405, 'GET, HEAD');
        return new Response(request.method === 'GET' ? document : null, { headers: {
          'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300',
          'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff',
        } });
      }
      const origin = request.headers.get('origin');
      if (origin !== null && origin !== site) return reply({ error: 'forbidden' }, 403);
      if (url.pathname === '/ucp/mcp') {
        if (request.method === 'OPTIONS') return await mcp.handle(request);
        if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405, 'POST, OPTIONS');
        const data = await bytes(request);
        // One operation per signed request. Never reuse a signature across a JSON-RPC batch.
        jsonBody(data);
        const clone = new Request(request.url, { method: 'POST', headers: request.headers, signal: request.signal, body: data });
        raw.set(clone, data);
        const response = await mcp.handle(clone);
        // Keep the isolated shopping endpoint stateless across replicas.
        const session = response.headers.get('mcp-session-id');
        if (session) {
          mcp.mcpRuntime?.close(session);
          response.headers.delete('mcp-session-id');
        }
        response.headers.set('cache-control', 'private, no-store');
        return response;
      }
      const matches = routes.filter(r => r.pattern.test(url.pathname));
      if (!matches.length) return reply({ error: 'not_found' }, 404);
      const route = matches.find(r => r.op.method === request.method);
      if (!route) return reply({ error: 'method_not_allowed' }, 405, matches.map(r => r.op.method).join(', '));
      const { op, pattern } = route;
      const platform = /^profile="([^"\\\s]+)"$/.exec(request.headers.get('UCP-Agent') ?? '')?.[1];
      if (!platform || !uuid.test(request.headers.get('Request-Id') ?? '')) throw bad();
      if (op.body && request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new UcpError(415, 'invalid_request', 'Expected application/json');
      }
      const rawBody = await bytes(request);
      if (!op.body && rawBody.length) throw bad();
      const result = await execute(op, {
        transport: 'rest', platform, request, signal: request.signal, rawBody, body: op.body ? jsonBody(rawBody) : {},
        id: pattern.exec(url.pathname)?.[1], idempotencyKey: request.headers.get('Idempotency-Key') ?? undefined,
      });
      return reply(result, op.name.startsWith('create_') ? 201 : 200);
    } catch (error) {
      const { status, data } = failure(error);
      return reply(data, status);
    }
  }
  return { handle };
}
