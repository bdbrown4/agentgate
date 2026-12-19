import { createAgentGateway } from '../../src/index.ts';
import { createCatalogTools, hostedProducts } from '../showcase/catalog.ts';
import { home } from './home.ts';

const maxBytes = 16 * 1024;
const maxActive = 32;
const deadlineMs = 10_000;
const instructions = 'Read-only sample catalog. Call list_categories or search_products, then get_product by id. ' +
  'Prices are in USD and inventory is fictional. No account is needed. Quotes and orders are available only in the browser simulation.';

function stop(status: number, message: string) {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
}

// Bound chunked input as well as requests with a Content-Length. A lookup
// requires a single small JSON-RPC message. Never fan a batch out into calls.
async function bounded(request: Request, signal: AbortSignal): Promise<Request | Response> {
  if (Number(request.headers.get('content-length')) > maxBytes) return stop(413, 'Request too large');
  if (!request.body) return request;
  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const bytes = new Uint8Array(maxBytes);
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) return stop(408, 'Request timed out');
      if (done) break;
      if (length + value.length > maxBytes) {
        cancel();
        return stop(413, 'Request too large');
      }
      bytes.set(value, length);
      length += value.length;
    }
    const body = bytes.subarray(0, length);
    if (new TextDecoder().decode(body).trimStart().startsWith('[')) return stop(400, 'Send one MCP request at a time');
    return new Request(request.url, { method: request.method, headers: request.headers, body, signal });
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function createCatalogService(origin: string) {
  const site = new URL(origin);
  if (site.origin !== origin || (site.protocol !== 'https:' && !(site.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(site.hostname)))) throw new Error('Expected a bare HTTPS origin or loopback HTTP');
  const gateway = createAgentGateway({
    site: {
      name: 'Mentor Kitchen Supply',
      url: origin,
      description: 'Try AgentGate with a read-only sample catalog. Search 12 kitchen supplies, check stock and compare prices in USD.',
    },
    surfaces: { a2a: false },
    rateLimit: { max: 120, windowMs: 60_000 },
    cors: { origins: [origin, 'https://bdbrown4.github.io'] },
    guides: {
      agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true,
      facts: [{ title: 'Sample data', body: instructions }],
    },
    mcp: {
      serverInfo: { name: 'mentor-kitchen-catalog', version: '1.0.0' },
      instructions, tools: createCatalogTools(hostedProducts),
    },
    webMcp: { credentials: 'omit', result: 'structured' },
  });
  for (const path of ['/', '/index.md']) gateway.document(path, request => home(request, gateway));
  let active = 0;

  async function dispatch(request: Request, remoteAddress?: string): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (url.origin !== origin || (request.headers.has('host') && request.headers.get('host') !== site.host)) {
      return stop(421, 'Use the configured catalog origin');
    }
    if (active >= maxActive) return stop(503, 'Catalog busy');
    if (request.signal.aborted) return stop(408, 'Request cancelled');
    active++;
    try {
      // Dispatch only the explicitly mounted HTTP gateway. No static-file or
      // shop API fallback. Requests never select a destination or a gateway.
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(deadlineMs)]);
      const incoming = await bounded(request, signal);
      if (incoming instanceof Response) return incoming;
      if (path === '/mcp' && incoming.headers.has('mcp-session-id')) return stop(404, 'This catalog is stateless. Reconnect without a session.');
      const response = await gateway.handle(incoming, { remoteAddress });
      if (path !== '/mcp') return response;
      if (request.method === 'OPTIONS' && response.ok) {
        response.headers.set('access-control-allow-methods', 'POST, OPTIONS');
        response.headers.set('allow', 'POST, OPTIONS');
        response.headers.append('access-control-allow-headers', 'mcp-method, mcp-name');
      }
      // Session IDs are optional on legacy Streamable HTTP. The public demo
      // needs no per-client state or server-initiated messages. Release any
      // local session immediately instead of advertising a worker-bound ID.
      const session = response.headers.get('mcp-session-id');
      if (session) {
        gateway.mcpRuntime?.close(session);
        response.headers.delete('mcp-session-id');
      }
      if (request.method === 'GET' && [400, 405].includes(response.status)) {
        const headers = new Headers(response.headers);
        const accept = request.headers.get('accept') ?? '';
        if (accept.includes('text/html') && !accept.includes('text/event-stream')) {
          return new Response(null, { status: 303, headers: { location: origin + '/#endpoint', vary: 'Accept' } });
        }
        headers.set('allow', 'POST, OPTIONS');
        headers.set('content-type', 'application/json; charset=utf-8');
        return Response.json({ message: 'Connect an MCP client using Streamable HTTP POST.', endpoint: origin + '/mcp',
          instructions: origin + '/', card: origin + '/mcp/server-card' }, { status: 405, headers });
      }
      return response;
    } finally {
      active--;
    }
  }
  return dispatch;
}
