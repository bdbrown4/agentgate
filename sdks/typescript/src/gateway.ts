import type { GatewayOptions, InputSchema } from './types.ts';
import { json, joinPath, notFound, resolveOptions, type AuditEvent, type Principal, type ResolvedOptions, type ToolCallDecision } from './types.ts';
import { RateLimiter, rateLimitKey, authenticate, extractApiKey, matchApiKey, hasScopes } from './middleware.ts';
import { Registry, type ToolProvider } from './registry.ts';
import { compactTool } from './compact-tool.ts';
import { mountLlmsTxt } from './surfaces/llms-txt.ts';
import { a2aPreflight, mountA2A, type AgentSkill } from './surfaces/a2a.ts';
import { mountMcp, type McpPrompt, type McpResource, type McpRuntime, type McpTool } from './surfaces/mcp.ts';
import { AI_CATALOG_TYPE, mountAiCatalog } from './surfaces/ai-catalog.ts';
import { mountGuides } from './surfaces/guides.ts';
import { mountWebMcp } from './surfaces/webmcp.ts';
import { OAuthServer, mountOAuth, mountResourceMetadata } from './oauth.ts';
import { ApprovalGate, mountApprovals } from './approval.ts';
import { mountPayments } from './payments/surface.ts';
import { mcpRequestPolicy, privateNetworkOrigin } from './http-policy.ts';

type RequestAuth = () => ReturnType<typeof authenticate>;

interface Route {
  method: string;
  path: string;
  handler: (req: Request, auth: RequestAuth, readJson: () => Promise<unknown>) => Promise<Response> | Response;
  principalQuota?: boolean;
  document?: boolean;
}

/**
 * Invalid gateway configuration, raised before the gateway serves a request
 * (or when a plugin registers an invalid entry later). The message names the
 * offending item and the fix.
 */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

/**
 * A registered tool's approval or scope policy changed after registration.
 * Dispatch refuses it: the changed policy never passed validateTool, so the
 * handler must not run under it. Unregister the tool and register a corrected
 * version (which re-runs validation) instead of mutating the registered object.
 */
export class ToolPolicyChangedError extends Error {
  constructor(toolName: string) {
    super(
      `Tool "${toolName}" changed its approval or scope policy after registration. ` +
        `Unregister it and register the corrected tool so the new policy is validated.`,
    );
    this.name = 'ToolPolicyChangedError';
  }
}

/**
 * What a plugin sees while it sets itself up. Registrations go through these
 * methods (never the raw registry) so the plugin's name is recorded as owner
 * and its namespace, when it opted into one, is applied.
 */
export interface PluginApi {
  /** The gateway being extended. */
  readonly gateway: AgentGateway;
  /** The plugin's name, as recorded in the registry. */
  readonly name: string;
  /** The prefix applied to registered names, when the plugin opted in. */
  readonly namespace?: string;
  tool<S extends InputSchema>(tool: McpTool<S>): void;
  /** Resource URIs are identity - they are never prefixed, only clashes fail. */
  resource(resource: McpResource): void;
  prompt(prompt: McpPrompt): void;
  skill(skill: AgentSkill): void;
}

/** A unit of extra functionality: gateway.use({ name, setup }) at startup or later. */
export interface GatewayPlugin {
  /** Owner name recorded in the registry and shown in conflict errors. */
  name: string;
  /**
   * Opt into a prefix instead of failing on a name clash: everything the
   * plugin registers lands as `<namespace>__<name>`.
   */
  namespace?: string;
  setup(api: PluginApi): void;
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
  /** The human-approval gate, when approvals are configured. */
  readonly approvals?: ApprovalGate;
  /** Control over live MCP sessions and SSE streams (broadcast notifications, close sessions). */
  mcpRuntime?: McpRuntime;
  /**
   * The live registry every surface reads from. The config fills it at
   * startup; anything can add to it later through plugins or the gateway's
   * own API. Duplicate keys fail loudly.
   */
  readonly registry: {
    tools: Registry<McpTool<any>>;
    resources: Registry<McpResource>;
    prompts: Registry<McpPrompt>;
    skills: Registry<AgentSkill>;
  };
  private routes: Route[] = [];
  private readonly formats = new WeakMap<McpTool<InputSchema>, NonNullable<ReturnType<typeof compactTool>>>();
  private limiter?: RateLimiter;
  private readonly mcpHttp?: { path: string; accepts: ReturnType<typeof mcpRequestPolicy> };
  /** The approval/scope policy each tool was validated with at registration. */
  private readonly toolPolicy = new Map<string, { requiresApproval: boolean; scopes: readonly string[] }>();

  /** Read-only view of the live tool set, for handlers, plugins and hosts. */
  get tools(): ToolProvider<McpTool<any>> {
    const registry = this.registry.tools;
    return {
      get revision() { return registry.revision; },
      get: (key) => registry.get(key),
      has: (key) => registry.has(key),
      list: () => registry.list(),
      ownerOf: (key) => registry.ownerOf(key),
    };
  }

  constructor(options: GatewayOptions) {
    this.options = resolveOptions(options);
    if (this.options.surfaces.mcp) {
      this.mcpHttp = {
        path: this.path('/mcp'),
        accepts: mcpRequestPolicy(this.options.site.url, this.options.mcp?.allowedHosts),
      };
    }
    this.registry = {
      tools: new Registry((tool) => tool.name, (tool) => {
        this.validateTool(tool);
        try {
          const format = compactTool(tool, this.options.mcp?.jsonSchema);
          if (format) this.formats.set(tool, format);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Invalid compact response schema.';
          throw new ConfigurationError(`Tool "${tool.name}": ${reason}`);
        }
      }, {
        onRegistered: (tool) => this.recordToolPolicy(tool),
        onUnregistered: (name, tool) => {
          this.formats.delete(tool);
          this.toolPolicy.delete(name);
        },
      }),
      resources: new Registry((resource) => resource.uri, resource => this.registerAccess(resource)),
      prompts: new Registry((prompt) => prompt.name, prompt => this.registerAccess(prompt)),
      skills: new Registry((skill) => skill.id),
    };
    if (this.options.rateLimit) this.limiter = new RateLimiter(this.options.rateLimit);
    if (this.options.auth?.oauth) this.oauth = new OAuthServer(this, this.options.auth.oauth);
    if (this.options.approvals) {
      const approvalPath = this.options.approvals.path ?? '/approvals';
      if (this.options.state.takeIsAtomic !== true) {
        throw new ConfigurationError(
          'Approvals need a state store whose take() is atomic (StateStore.takeIsAtomic): ' +
            'a non-atomic take can hand one approval to two concurrent calls. Use MemoryStore, ' +
            'the SQLite/PostgreSQL/Redis adapters, or a custom store that guarantees it.',
        );
      }
      if (typeof this.options.state.add !== 'function' || typeof this.options.state.compareAndSet !== 'function') {
        throw new ConfigurationError('Approvals need atomic add and compareAndSet on the state store.');
      }
      this.approvals = new ApprovalGate({
        store: this.options.state,
        ttlMs: this.options.approvals.ttlMs,
        pendingLimit: this.options.approvals.pendingLimit,
        url: (id) => this.absolutePath(approvalPath, id),
        onRequest: this.options.approvals.onRequest,
        require: this.options.approvals.require,
        describe: this.options.approvals.describe,
        onEvent: (event) => this.emit(event),
      });
    }
    for (const tool of this.options.mcp?.tools ?? []) this.registry.tools.register(tool, 'config');
    for (const resource of this.options.mcp?.resources ?? []) this.registry.resources.register(resource, 'config');
    for (const prompt of this.options.mcp?.prompts ?? []) this.registry.prompts.register(prompt, 'config');
    for (const skill of this.options.a2a?.skills ?? []) this.registry.skills.register(skill, 'config');
    if (this.options.auth?.required) this.validateIdentitySource();
  }

  /**
   * The single scope decision for invoking a tool. MCP calls, A2A handlers and
   * host code that maps a browser or A2A request to the same operation all use
   * this, so every route applies the same rule. Approval and ownership are
   * separate, per-call concerns: hosts remain responsible for passing the
   * authenticated principal (never client-supplied ids) and for the data-level
   * check that a customer can only see their own rows.
   */
  decideToolCall(principal: Principal, tool: Pick<McpTool, 'name' | 'scopes'>): ToolCallDecision {
    if (hasScopes(principal, tool.scopes)) return { allowed: true };
    return { allowed: false, reason: 'missing_scopes', requiredScopes: tool.scopes ?? [] };
  }

  private readonly accessScopes = new WeakMap<McpResource | McpPrompt, readonly string[]>();

  private registerAccess(entry: McpResource | McpPrompt): void {
    if (entry.scopes !== undefined) {
      if (!Array.isArray(entry.scopes) || !entry.scopes.length ||
          entry.scopes.findIndex(scope => typeof scope !== 'string' || !scope.trim()) !== -1)
        throw new ConfigurationError('MCP resource and prompt scopes must be non-empty strings in a non-empty array.');
      this.validateIdentitySource(entry.name);
    }
    this.accessScopes.set(entry, [...(entry.scopes ?? [])]);
  }

  /** @internal Omitted scopes preserve public resources and prompts. Changes require re-registration. */
  canRead(principal: Principal, entry: McpResource | McpPrompt): boolean {
    const scopes = this.accessScopes.get(entry);
    return !!scopes && scopes.length === (entry.scopes?.length ?? 0) &&
      scopes.every((scope, index) => scope === entry.scopes?.[index]) && hasScopes(principal, entry.scopes);
  }

  /** Tools this principal could call - the per-principal view behind tools/list and discovery. */
  visibleTools(principal: Principal): McpTool<any>[] {
    return this.registry.tools.list().filter((tool) => this.decideToolCall(principal, tool).allowed).map(tool => {
      const format = this.formats.get(tool);
      return format ? { ...tool, ...format.descriptor } : tool;
    });
  }

  /** @internal Format associated with the original registered tool, before wire metadata was added. */
  compactFormat(tool: McpTool<any>) {
    return this.formats.get(tool);
  }

  /**
   * Per-tool configuration rules, applied at startup AND to everything a
   * plugin registers later:
   * - a tool that requires approval needs an approval service;
   * - every tool needs public: true or scopes unless v2 compatibility is enabled;
   * - scoped tools always need an identity source.
   */
  private validateTool(tool: McpTool<InputSchema>): void {
    if (tool.outputSchema !== undefined && tool.outputSchema?.type !== 'object') {
      throw new ConfigurationError(`Tool "${tool.name}" needs an object at the root of outputSchema.`);
    }
    if (tool.requiresApproval && !this.approvals) {
      throw new ConfigurationError(
        `Tool "${tool.name}" requires approval but no approval service is configured. ` +
          `Add approvals: { ... } to the gateway options, or remove requiresApproval from the tool.`,
      );
    }
    if (tool.scopes !== undefined && (!Array.isArray(tool.scopes) ||
      tool.scopes.findIndex(scope => typeof scope !== 'string' || !scope.trim()) !== -1)) {
      throw new ConfigurationError(`Tool "${tool.name}" must declare scopes as an array of non-empty strings.`);
    }
    if (tool.scopes?.length) {
      this.validateIdentitySource(tool.name);
    } else if (tool.public !== true && this.options.access?.requireExplicitPolicy !== false) {
      throw new ConfigurationError(
        `Tool "${tool.name}" has no access policy. Declare public: true for an open tool or set scopes for a protected tool. ` +
          'For v2 migration only, access.requireExplicitPolicy: false permits undeclared tools.',
      );
    }
  }

  private recordToolPolicy(tool: Pick<McpTool, 'name' | 'requiresApproval' | 'scopes'>): void {
    this.toolPolicy.set(tool.name, {
      requiresApproval: tool.requiresApproval === true,
      scopes: Object.freeze([...(tool.scopes ?? [])]),
    });
  }

  /**
   * The approval/scope policy recorded when the tool was registered. A
   * registered tool object is live: a plugin (or anything else holding it) can
   * flip requiresApproval or widen scopes after validation. Dispatch compares
   * the live object against this snapshot and refuses mismatches instead of
   * running a handler under a policy that was never validated.
   */
  registeredPolicy(tool: Pick<McpTool, 'name' | 'requiresApproval' | 'scopes'>): {
    requiresApproval: boolean;
    scopes: readonly string[];
  } {
    const recorded = this.toolPolicy.get(tool.name);
    if (recorded === undefined) {
      // Unregistered tools (e.g. a bare object passed straight to a surface)
      // are judged by what they declare right now.
      return { requiresApproval: tool.requiresApproval === true, scopes: [...(tool.scopes ?? [])] };
    }
    return recorded;
  }

  /**
   * Throws when a tool's live policy no longer matches what was validated at
   * registration. The safe path is to unregister the tool and register a
   * corrected version, which re-runs validateTool.
   */
  assertToolPolicyUnchanged(tool: Pick<McpTool, 'name' | 'requiresApproval' | 'scopes'>): void {
    const recorded = this.registeredPolicy(tool);
    const liveApproval = tool.requiresApproval === true;
    const liveScopes = [...(tool.scopes ?? [])];
    const scopesEqual =
      liveScopes.length === recorded.scopes.length && liveScopes.every((scope) => recorded.scopes.includes(scope));
    if (liveApproval !== recorded.requiresApproval || !scopesEqual) {
      throw new ToolPolicyChangedError(tool.name);
    }
  }

  /**
   * Authentication that can never succeed is a configuration error: scoped
   * tools (or auth.required) need at least one identity source.
   */
  private validateIdentitySource(toolName?: string): void {
    const auth = this.options.auth;
    const hasSource = (auth?.keys?.length ?? 0) > 0 || Boolean(auth?.verify) || (auth?.authenticators?.length ?? 0) > 0 || Boolean(auth?.oauth);
    if (!hasSource) {
      const why = toolName === undefined ? 'auth.required is true' : `tool "${toolName}" declares scopes`;
      throw new ConfigurationError(
        `Authentication is required (${why}) but no identity source is configured. ` +
          `Provide auth.keys, auth.verify, auth.authenticators or auth.oauth.`,
      );
    }
  }

  /**
   * Extend the gateway with a plugin. Safe to call at any time: surfaces read
   * the registry per request, so registrations made later appear on the next
   * request. A name clash throws RegistryConflictError unless the plugin
   * opted into a namespace.
   */
  use(plugin: GatewayPlugin, options: { namespace?: string | false } = {}): this {
    const namespace = options.namespace === undefined ? plugin.namespace : options.namespace === false ? undefined : options.namespace;
    plugin.setup(this.pluginApi(plugin, namespace));
    return this;
  }

  private pluginApi(plugin: GatewayPlugin, namespace?: string): PluginApi {
    const prefix = namespace ? `${namespace}__` : '';
    const prefixed = <T extends { name: string }>(item: T): T => (prefix ? { ...item, name: prefix + item.name } : item);
    return {
      gateway: this,
      name: plugin.name,
      namespace,
      tool: (tool) => {
        this.registry.tools.register(prefixed(tool), plugin.name);
      },
      resource: (resource) => {
        this.registry.resources.register(resource, plugin.name);
      },
      prompt: (prompt) => {
        this.registry.prompts.register(prefixed(prompt), plugin.name);
      },
      skill: (skill) => {
        this.registry.skills.register(prefix ? { ...skill, id: prefix + skill.id } : skill, plugin.name);
      },
    };
  }

  /** Authenticate a protocol request. Surfaces call this before doing work. */
  async requireAuth(req: Request): Promise<{ principal: Principal } | { response: Response }> {
    const hasMetadata = this.oauth || this.options.auth?.authorizationServer;
    return authenticate(
      req,
      this.options.auth,
      this.oauth ? (token) => this.oauth!.verifyAsync(token) : undefined,
      hasMetadata ? this.absolutePath('/.well-known/oauth-protected-resource') : undefined,
    ).catch(() => {
      console.warn('AgentGate identity provider unavailable');
      return { response: json({ error: 'temporarily_unavailable' }, 503, {
        'retry-after': '5', 'cache-control': 'private, no-store',
      }) };
    });
  }

  /** Emit a structured audit event. A faulty hook never breaks a request. */
  emit(event: Omit<AuditEvent, 'ts'> & { ts?: string }): void {
    try {
      const audit = this.options.onEvent?.({ ts: new Date().toISOString(), ...event } as AuditEvent);
      void Promise.resolve(audit).catch(() => console.warn('AgentGate audit callback failed'));
    } catch {
      /* audit failures are not request failures */
    }
  }

  /** Register a route. Internal for now; surfaces call it during setup. */
  route(method: string, path: string, handler: Route['handler']): void {
    this.authRoute(method, path, handler, false);
  }

  /** Only routes that use gateway identity may resolve credentials for quota accounting. */
  authRoute(method: string, path: string, handler: Route['handler'], principalQuota = true): void {
    this.routes.push({ method: method.toUpperCase(), path: path.replace(/\/+$/, '') || '/', handler, principalQuota });
  }

  /** A discovery document uses the same renderer and authorization for GET and HEAD. */
  document(path: string, handler: Route['handler'], principalQuota = false): void {
    const fixedPath = path.replace(/\/+$/, '') || '/';
    for (const method of ['GET', 'HEAD']) {
      this.routes.push({ method, path: fixedPath, handler, document: true, principalQuota });
    }
  }

  /** Check first-match routing, including any earlier wildcard. A document can still require authorization. */
  isDocument(pathname: string): boolean {
    const path = pathname.replace(/\/+$/, '') || '/';
    return ['GET', 'HEAD'].every((method) =>
      this.routes.find((route) => this.matches(route, method, path))?.document === true);
  }

  /** Whether a pathname belongs to the gateway. Adapters check this before taking over a request. */
  matchesPath(pathname: string): boolean {
    const path = new URL(pathname, 'http://gateway.invalid').pathname.replace(/\/+$/, '') || '/';
    return this.routes.some((route) => this.matches(route, route.method, path));
  }

  /** Exact match, or a prefix match when the route path ends with '/*'. */
  private matches(route: Route, method: string, path: string): boolean {
    if (route.method !== method && route.method !== 'ANY') return false;
    if (route.path.endsWith('/*')) return path.startsWith(route.path.slice(0, -1));
    return route.path === path;
  }

  async handle(req: Request, context: { remoteAddress?: string } = {}): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const started = Date.now();

    // Check the mounted transport before preflight, authentication and dispatch.
    // A CORS response header alone does not prevent a request from executing.
    const isMcp = path === this.mcpHttp?.path;
    if (isMcp && !this.mcpHttp?.accepts(url, req.headers, this.options.cors)) {
      this.emit({ type: 'request', method: req.method, path, status: 403, durationMs: Date.now() - started });
      return new Response(null, { status: 403, headers: { 'cache-control': 'no-store', vary: 'Origin' } });
    }

    if (req.method === 'OPTIONS') {
      const { allow, allowHeaders } = a2aPreflight(this, path) ?? {
        allow: 'GET, POST, DELETE, OPTIONS',
        allowHeaders: 'content-type, authorization, payment-authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id',
      };
      const preflight = new Response(null, {
        status: 204,
        headers: {
          allow,
          'access-control-allow-methods': allow,
          'access-control-allow-headers': allowHeaders,
          'access-control-max-age': '86400',
          vary: 'Access-Control-Request-Method, Access-Control-Request-Private-Network',
        },
      });
      this.cors(preflight, req, isMcp);
      const origin = privateNetworkOrigin(req, this.options.cors);
      if (origin) {
        preflight.headers.set('access-control-allow-origin', origin);
        preflight.headers.set('access-control-allow-private-network', 'true');
      }
      return preflight;
    }

    const route = this.routes.find(candidate => this.matches(candidate, req.method, path));
    // Each dispatch owns one authentication result, even if a host reuses a
    // Request. Never cache a decision across requests or parse unverified claims.
    let decision: ReturnType<typeof authenticate> | undefined;
    const resolveAuth = () => decision ??= this.requireAuth(req);
    // Read at most once. This avoids cloning (and buffering twice) the entire
    // request when the limiter and the MCP handler both need the envelope.
    let parsed: Promise<unknown> | undefined;
    const readJson = () => parsed ??= req.json();
    let limit: ReturnType<RateLimiter['check']> | undefined;
    if (this.limiter && !(req.method === 'GET' && path === this.path('/health'))) {
      const units = async () => {
        const envelope = isMcp && req.method === 'POST' ? await readJson().catch(() => undefined) : undefined;
        return Array.isArray(envelope) && envelope.length > 0 && envelope.length <= 256 ? envelope.length : 1;
      };
      const token = extractApiKey(req);
      const staticKey = !!token && !!matchApiKey(token, this.options.auth?.keys);
      const bucket = (principal?: Principal) => rateLimitKey(req, {
        trustProxy: this.options.rateLimit?.trustProxy,
        remoteAddress: context.remoteAddress,
        isKnownToken: () => staticKey,
        principal,
      });
      const key = bucket();
      if (token && route?.principalQuota && !staticKey) {
        limit = await this.limiter.checkCredential(key, async () => {
          // Failed credentials have a separate quota. The handler reuses
          // this same decision, including any provider error.
          const result = await resolveAuth().catch(() => undefined);
          return result && 'principal' in result && !result.principal.anonymous && result.principal.id
            ? bucket(result.principal) : undefined;
        }, units);
      } else {
        const cost = isMcp && req.method === 'POST' ? await units() : 1;
        limit = this.limiter.shared ? await this.limiter.checkShared(key, cost) : this.limiter.check(key, cost);
      }
      if (!limit.ok) {
        const retryAfterMs = Math.max(0, limit.resetAt - Date.now());
        const response = json(
          { error: 'rate_limited', message: 'Too many requests', retryAfterMs },
          429,
          { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))), ...this.rateHeaders(limit) },
        );
        this.emit({ type: 'request', method: req.method, path, status: 429, durationMs: Date.now() - started });
        return this.cors(req.method === 'HEAD' ? new Response(null, response) : response, req, isMcp);
      }
    }

    let response: Response | undefined;
    try {
      if (route) response = await route.handler(req, resolveAuth, readJson);
    } catch (err) {
      // A throwing surface must not escape the gateway (or leak its message).
      console.error(`[agentgate] ${req.method} ${path} threw:`, err);
      response = json(
        { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } },
        500,
      );
    }
    // Fetch responses and Response.redirect() may have immutable headers.
    response = response ? new Response(response.body, response) : notFound();
    if (req.method === 'HEAD' && response.body) response = new Response(null, response);

    if (limit) for (const [header, value] of Object.entries(this.rateHeaders(limit))) response.headers.set(header, value);

    this.emit({ type: 'request', method: req.method, path, status: response.status, durationMs: Date.now() - started });
    return this.cors(this.advertise(response), req, isMcp);
  }

  private rateHeaders(limit: { limit: number; remaining: number; resetAt: number }): Record<string, string> {
    return {
      'x-ratelimit-limit': String(limit.limit),
      'x-ratelimit-remaining': String(limit.remaining),
      'x-ratelimit-reset': String(Math.ceil(limit.resetAt / 1000)),
    };
  }

  private cors(response: Response, req: Request, isMcp: boolean): Response {
    const allowed = this.options.cors?.origins ?? [];
    if (!response.headers.has('access-control-allow-origin') && allowed.length) {
      const requestOrigin = req.headers.get('origin');
      // '*' if allowed, else echo the caller's origin when it is on the list.
      const origin = allowed.includes('*') ? '*' : requestOrigin && allowed.includes(requestOrigin) ? requestOrigin : undefined;
      if (origin) response.headers.set('access-control-allow-origin', origin);
    }
    if (isMcp || allowed.length) response.headers.append('vary', 'Origin');
    if (!response.headers.has('access-control-expose-headers')) {
      response.headers.set('access-control-expose-headers', 'link, www-authenticate, payment-receipt, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset');
    }
    return response;
  }

  /** Add discovery hints every agent-facing response should carry. */
  private advertise(response: Response): Response {
    if (this.options.surfaces.aiCatalog && !response.headers.has('link')) {
      response.headers.set('link', `<${this.absolutePath('/.well-known/ai-catalog.json')}>; rel="ai-catalog"; type="${AI_CATALOG_TYPE}"`);
    }
    return response;
  }

  /** The path (with basePath) a surface's route lives at. */
  path(...segments: string[]): string {
    return joinPath(this.options.basePath, ...segments);
  }

  /** Absolute URL for a surface route, using the configured site URL. */
  absolutePath(...segments: string[]): string {
    return new URL(this.options.site.url).href.replace(/\/+$/, '') + this.path(...segments);
  }
}

export function createAgentGateway(options: GatewayOptions): AgentGateway {
  const gateway = new AgentGateway(options);
  gateway.route('GET', gateway.path('/health'), () => json({ ok: true, name: gateway.options.site.name }));
  if (gateway.oauth) mountOAuth(gateway, gateway.oauth);
  else mountResourceMetadata(gateway);
  if (gateway.approvals) mountApprovals(gateway, gateway.approvals, gateway.options.approvals?.path ?? '/approvals');
  if (gateway.options.surfaces.llmsTxt) mountLlmsTxt(gateway);
  if (gateway.options.surfaces.aiCatalog) mountAiCatalog(gateway);
  if (gateway.options.surfaces.mcp) {
    gateway.mcpRuntime = mountMcp(gateway, gateway.options.mcp ?? {});
    mountWebMcp(gateway);
  }
  if (gateway.options.payments) mountPayments(gateway, gateway.options.payments);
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
  mountGuides(gateway);
  return gateway;
}
