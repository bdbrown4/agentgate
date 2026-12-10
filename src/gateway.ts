import type { GatewayOptions } from './types.ts';
import { json, joinPath, notFound, resolveOptions, type AuditEvent, type Principal, type ResolvedOptions } from './types.ts';
import { RateLimiter, rateLimitKey, authenticate } from './middleware.ts';
import { mountLlmsTxt } from './surfaces/llms-txt.ts';
import { mountA2A } from './surfaces/a2a.ts';
import { mountMcp } from './surfaces/mcp.ts';
import { mountAiCatalog } from './surfaces/ai-catalog.ts';
import { mountWebMcp } from './surfaces/webmcp.ts';

interface Route {
  method: string;
  path: string;
  handler: (req: Request) => Promise<Response> | Response;
}

/**
 * The agent gateway: one Fetch-compatible handler that serves every
 * agent-consumer surface (llms.txt, ai-catalog.json, A2A, MCP) plus
 * auth, rate limiting and CORS around them.
 */
export class AgentGateway {
  readonly options: ResolvedOptions;
  private routes: Route[] = [];
  private limiter?: RateLimiter;

  constructor(options: GatewayOptions) {
    this.options = resolveOptions(options);
    if (this.options.rateLimit) this.limiter = new RateLimiter(this.options.rateLimit);
  }

  /** Authenticate a protocol request. Surfaces call this before doing work. */
  requireAuth(req: Request): { principal: Principal } | { response: Response } {
    return authenticate(req, this.options.auth);
  }

  /** Emit a structured audit event. A faulty hook never breaks a request. */
  emit(event: Omit<AuditEvent, 'ts'> & { ts?: string }): void {
    try {
      this.options.onEvent?.({ ts: new Date().toISOString(), ...event } as AuditEvent);
    } catch {
      /* audit failures are not request failures */
    }
  }

  /** Register a route. Internal for now; surfaces call it during setup. */
  route(method: string, path: string, handler: Route['handler']): void {
    this.routes.push({ method: method.toUpperCase(), path: path.replace(/\/+$/, '') || '/', handler });
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const started = Date.now();

    if (req.method === 'OPTIONS') {
      const preflight = new Response(null, {
        status: 204,
        headers: {
          allow: 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization, x-api-key, mcp-session-id, mcp-protocol-version, last-event-id',
          'access-control-max-age': '86400',
        },
      });
      return this.cors(preflight);
    }

    let limit: ReturnType<RateLimiter['check']> | undefined;
    if (this.limiter) {
      limit = this.limiter.check(rateLimitKey(req));
      if (!limit.ok) {
        const retryAfterMs = Math.max(0, limit.resetAt - Date.now());
        const response = json(
          { error: 'rate_limited', message: 'Too many requests', retryAfterMs },
          429,
          { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))), ...this.rateHeaders(limit) },
        );
        this.emit({ type: 'request', method: req.method, path, status: 429, durationMs: Date.now() - started });
        return this.cors(response);
      }
    }

    let response: Response | undefined;
    for (const route of this.routes) {
      if (route.path === path && (route.method === req.method || route.method === 'ANY')) {
        response = await route.handler(req);
        break;
      }
    }
    response ??= notFound();

    if (limit) for (const [header, value] of Object.entries(this.rateHeaders(limit))) response.headers.set(header, value);

    this.emit({ type: 'request', method: req.method, path, status: response.status, durationMs: Date.now() - started });
    return this.cors(this.advertise(response));
  }

  private rateHeaders(limit: { limit: number; remaining: number; resetAt: number }): Record<string, string> {
    return {
      'x-ratelimit-limit': String(limit.limit),
      'x-ratelimit-remaining': String(limit.remaining),
      'x-ratelimit-reset': String(Math.ceil(limit.resetAt / 1000)),
    };
  }

  private cors(response: Response): Response {
    const origin = this.options.cors?.origins?.length ? this.options.cors.origins[0] : '*';
    if (!response.headers.has('access-control-allow-origin')) response.headers.set('access-control-allow-origin', origin);
    if (!response.headers.has('access-control-expose-headers')) {
      response.headers.set('access-control-expose-headers', 'link, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset');
    }
    return response;
  }

  /** Add discovery hints every agent-facing response should carry. */
  private advertise(response: Response): Response {
    if (this.options.surfaces.aiCatalog && !response.headers.has('link')) {
      response.headers.set('link', `<${this.absolutePath('/.well-known/ai-catalog.json')}>; rel="ai-catalog"`);
    }
    return response;
  }

  /** The path (with basePath) a surface's route lives at. */
  path(...segments: string[]): string {
    return joinPath(this.options.basePath, ...segments);
  }

  /** Absolute URL for a surface route, using the configured site URL. */
  absolutePath(...segments: string[]): string {
    return this.options.site.url.replace(/\/+$/, '') + this.path(...segments);
  }
}

export function createAgentGateway(options: GatewayOptions): AgentGateway {
  const gateway = new AgentGateway(options);
  gateway.route('GET', '/health', () => json({ ok: true, name: gateway.options.site.name }));
  if (gateway.options.surfaces.llmsTxt) mountLlmsTxt(gateway);
  if (gateway.options.surfaces.aiCatalog) mountAiCatalog(gateway);
  if (gateway.options.surfaces.mcp) {
    mountMcp(gateway, gateway.options.mcp ?? {});
    mountWebMcp(gateway);
  }
  if (gateway.options.surfaces.a2a) {
    const a2a = options.a2a ?? {};
    mountA2A(gateway, {
      onMessage: a2a.onMessage,
      onGetTask: a2a.onGetTask,
      onCancelTask: a2a.onCancelTask,
    }, a2a.skills ?? []);
  }
  return gateway;
}
