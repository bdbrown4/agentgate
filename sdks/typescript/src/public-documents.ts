import type { AgentGateway } from './gateway.ts';
import { rateLimitAddress } from './middleware.ts';
import { mergeVary } from './markdown.ts';
import { contentSignalHeaders, type ContentSignals } from './signals.ts';
import { documentPaths } from './traffic.ts';

/** Tool cards depend on the caller. Only static public documents are eligible. */
export type PublicDocument = Exclude<keyof typeof documentPaths, 'mcp-tool-card'>;

export interface PublicDocumentOptions {
  documents: readonly PublicDocument[];
  /** Exact browser origins or '*' for anonymous reads from any origin. */
  origins: readonly string[];
  signals?: ContentSignals;
  /** Optional static host renderer. Receives an anonymous GET, including on HEAD. */
  render?: (request: Request) => Response | Promise<Response>;
}

const methods = 'GET, HEAD, OPTIONS';
const exposed = ['Content-Signal', 'Link', 'X-Markdown-Tokens'];

/**
 * Call this before a host's origin check. A non-match returns undefined so the
 * caller can apply its own normal origin, authentication and routing policies.
 * This helper never dispatches a business request or accepts a custom route.
 */
export function publicDocumentHandler(gateway: AgentGateway, options: PublicDocumentOptions) {
  const paths = new Map<string, PublicDocument>();
  for (const key of options.documents) {
    if (!Object.hasOwn(documentPaths, key) || String(key) === 'mcp-tool-card') {
      throw new TypeError('Expected an anonymous public document');
    }
    const path = gateway.path(documentPaths[key]);
    if (gateway.isDocument(path)) paths.set(path, key);
  }
  const origins = new Set(options.origins);
  const anyOrigin = origins.has('*');
  const deny = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store', Vary: 'Origin' } });

  return async (request: Request, context: { remoteAddress?: string } = {}): Promise<Response | undefined> => {
    const { method } = request;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return undefined;
    const path = new URL(request.url).pathname;
    const key = paths.get(path);
    if (!key) return undefined;
    const origin = request.headers.get('origin');
    if (origin && !anyOrigin && !origins.has(origin)) return deny();
    const allowedHeaders = key === 'a2a-card' ? ['accept', 'a2a-version'] : ['accept'];
    const decorate = (headers: Headers) => {
      headers.delete('Access-Control-Allow-Credentials');
      headers.delete('Access-Control-Allow-Private-Network');
      headers.delete('Access-Control-Allow-Origin');
      if (anyOrigin || origin) headers.set('Access-Control-Allow-Origin', anyOrigin ? '*' : origin!);
      if (!anyOrigin) headers.set('Vary', mergeVary(headers.get('Vary'), ['Origin']));
      headers.set('Access-Control-Expose-Headers', mergeVary(headers.get('Access-Control-Expose-Headers'), exposed));
    };
    if (method === 'OPTIONS') {
      const requested = request.headers.get('Access-Control-Request-Method');
      const fields = request.headers.get('Access-Control-Request-Headers') ?? '';
      if ((requested && requested !== 'GET' && requested !== 'HEAD') ||
          fields.split(',').some(field => field.trim() && !allowedHeaders.includes(field.trim().toLowerCase()))) return deny();
      const headers = contentSignalHeaders(options.signals ?? {}, {
        Allow: methods, 'Access-Control-Allow-Methods': methods, 'Access-Control-Allow-Headers': allowedHeaders.join(', '),
        'Cache-Control': 'no-store', Vary: 'Access-Control-Request-Method, Access-Control-Request-Headers',
      });
      decorate(headers);
      return new Response(null, { status: 204, headers });
    }
    // Do not forward query strings, cookies, auth, or custom identity headers.
    const anonymous = new Request(new URL(gateway.options.site.url).origin + path, { signal: request.signal });
    for (const field of allowedHeaders) {
      const value = request.headers.get(field);
      if (value) anonymous.headers.set(field, value);
    }
    const response = await (options.render ? options.render(anonymous) : gateway.handle(anonymous, {
      remoteAddress: rateLimitAddress(request, { trustProxy: gateway.options.rateLimit?.trustProxy, remoteAddress: context.remoteAddress }),
    }));
    if (response.headers.has('set-cookie') || response.headers.has('www-authenticate') ||
        response.headers.has('access-control-allow-credentials') ||
        /(?:^|,)\s*(?:authorization|x-api-key|cookie)\s*(?:,|$)/i.test(response.headers.get('vary') ?? '')) {
      return deny();
    }
    const headers = contentSignalHeaders(options.signals ?? {}, response.headers);
    decorate(headers);
    if (key === 'a2a-card') headers.set('Vary', mergeVary(headers.get('Vary'), ['Accept', 'A2A-Version']));
    return new Response(method === 'HEAD' ? null : response.body, { status: response.status, statusText: response.statusText, headers });
  };
}
