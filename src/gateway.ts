import type { GatewayOptions } from './types.ts';
import { json, joinPath, notFound, resolveOptions, type AuditEvent, type Principal, type ResolvedOptions } from './types.ts';
import { RateLimiter, rateLimitKey, authenticate, matchApiKey } from './middleware.ts';
import { Registry } from './registry.ts';
import { mountLlmsTxt } from './surfaces/llms-txt.ts';
import { mountA2A, type AgentSkill } from './surfaces/a2a.ts';
import { mountMcp, type McpPrompt, type McpResource, type McpRuntime, type McpTool } from './surfaces/mcp.ts';
import { mountAiCatalog } from './surfaces/ai-catalog.ts';
import { mountWebMcp } from './surfaces/webmcp.ts';
import { OAuthServer, mountOAuth } from './oauth.ts';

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
  /** The OAuth 2.1 authorization server, when auth.oauth is configured. */
  readonly oauth?: OAuthServer;
  /** Control over live MCP sessions and SSE streams (broadcast notifications, close sessions). */
  mcpRuntime?: McpRuntime;
  /**
   * The live registry every surface reads from. The config fills it at
   * startup; anything can add to it later (the public API for that lands in
   * 0.5). Duplicate keys fail loudly.
   */
  readonly registry: {
    tools: Registry<McpTool>;
    resources: Registry<McpResource>;
    prompts: Registry<McpPrompt>;
    skills: Registry<AgentSkill>;
  };
  private routes: Route[] = [];
  private limiter?: RateLimiter;

  constructor(options: GatewayOptions) {
    this.options = resolveOptions(options);
    this.registry = {
      tools: new Registry((tool) => tool.name),
      resources: new Registry((resource) => resource.uri),
      prompts: new Registry((prompt) => prompt.name),
      skills: new Registry((skill) => skill.id),
    };
    for (const tool of this.options.mcp?.tools ?? []) this.registry.tools.register(tool, 'config');
    for (const resource of this.options.mcp?.resources ?? []) this.registry.resources.register(resource, 'config');
    for (const prompt of this.options.mcp?.prompts ?? []) this.registry.prompts.register(prompt, 'config');
    for (const skill of this.options.a2a?.skills ?? []) this.registry.skills.register(skill, 'config');
    if (this.options.rateLimit) this.limiter = new RateLimiter(this.options.rateLimit);
    if (this.options.auth?.oauth) this.oauth = new OAuthServer(this, this.options.auth.oauth);
  }

  /** Authenticate a protocol request. Surfaces call this before doing work. */
  async requireAuth(req: Request): Promise<{ principal: Principal } | { response: Response }> {
    return authenticate(
      req,
      this.options.auth,
      this.oauth ? (token) => this.oauth!.verify(token) : undefined,
      this.oauth ? this.absolutePath('/.well-known/oauth-protected-resource') : undefined,
    );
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

  /** Whether a pathname belongs to the gateway. Adapters check this before taking over a request. */
  matchesPath(pathname: string): boolean {
    const path = new URL(pathname, 'http://gateway.invalid').pathname.replace(/\/+$/, '') || '/';
    return this.routes.some((route) => route.path === path);
  }

  async handle(req: Request, context: { remoteAddress?: string } = {}): Promise<Response> {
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
      return this.cors(preflight, req);
    }

    let limit: ReturnType<RateLimiter['check']> | undefined;
    if (this.limiter) {
      limit = this.limiter.check(
        rateLimitKey(req, {
          trustProxy: this.options.rateLimit?.trustProxy,
          remoteAddress: context.remoteAddress,
          isKnownToken: (token) => Boolean(matchApiKey(token, this.options.auth?.keys ?? [])),
        }),
      );
      if (!limit.ok) {
        const retryAfterMs = Math.max(0, limit.resetAt - Date.now());
        const response = json(
          { error: 'rate_limited', message: 'Too many requests', retryAfterMs },
          429,
          { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))), ...this.rateHeaders(limit) },
        );
        this.emit({ type: 'request', method: req.method, path, status: 429, durationMs: Date.now() - started });
        return this.cors(response, req);
      }
    }

    let response: Response | undefined;
    try {
      for (const route of this.routes) {
        if (route.path === path && (route.method === req.method || route.method === 'ANY')) {
          response = await route.handler(req);
          break;
        }
      }
    } catch (err) {
      // A throwing surface must not escape the gateway (or leak its message).
      console.error(`[agentgate] ${req.method} ${path} threw:`, err);
      response = json(
        { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } },
        500,
      );
    }
    response ??= notFound();

    if (limit) for (const [header, value] of Object.entries(this.rateHeaders(limit))) response.headers.set(header, value);

    this.emit({ type: 'request', method: req.method, path, status: response.status, durationMs: Date.now() - started });
    return this.cors(this.advertise(response), req);
  }

  private rateHeaders(limit: { limit: number; remaining: number; resetAt: number }): Record<string, string> {
    return {
      'x-ratelimit-limit': String(limit.limit),
      'x-ratelimit-remaining': String(limit.remaining),
      'x-ratelimit-reset': String(Math.ceil(limit.resetAt / 1000)),
    };
  }

  private cors(response: Response, req?: Request): Response {
    const allowed = this.options.cors?.origins ?? [];
    if (!response.headers.has('access-control-allow-origin') && allowed.length) {
      const requestOrigin = req?.headers.get('origin');
      // '*' if allowed, else echo the caller's origin when it is on the list.
      const origin = allowed.includes('*') ? '*' : requestOrigin && allowed.includes(requestOrigin) ? requestOrigin : undefined;
      if (origin) response.headers.set('access-control-allow-origin', origin);
      response.headers.append('vary', 'Origin');
    }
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
  gateway.route('GET', gateway.path('/health'), () => json({ ok: true, name: gateway.options.site.name }));
  if (gateway.oauth) mountOAuth(gateway, gateway.oauth);
  if (gateway.options.surfaces.llmsTxt) mountLlmsTxt(gateway);
  if (gateway.options.surfaces.aiCatalog) mountAiCatalog(gateway);
  if (gateway.options.surfaces.mcp) {
    gateway.mcpRuntime = mountMcp(gateway, gateway.options.mcp ?? {});
    mountWebMcp(gateway);
  }
  if (gateway.options.surfaces.a2a) {
    const a2a = options.a2a ?? {};
    mountA2A(gateway, {
      onMessage: a2a.onMessage,
      onGetTask: a2a.onGetTask,
      onCancelTask: a2a.onCancelTask,
      store: a2a.store,
      scopes: a2a.scopes,
      taskOwner: a2a.taskOwner,
    });
  }
  return gateway;
}
