// ── Public configuration ─────────────────────────────────────────────

import type { JsonSchema } from './validate.ts';
import type { MarkdownOptions } from './markdown.ts';
import { MemoryStore, type StateStore } from './state.ts';

export interface SiteInfo {
  /** Human name of the company or app, shown in llms.txt and ai-catalog.json. */
  name: string;
  /** Public base URL, e.g. https://kitchen.example (no trailing slash needed). */
  url: string;
  /** One-line description of what the site does. */
  description?: string;
}

export interface ApiKey {
  /** The secret value. Never log or echo it. */
  key: string;
  /** Human name for audit events, e.g. 'acme-corp'. */
  name?: string;
  /** What this key may do, e.g. ['orders:read']. '*' means everything. */
  scopes?: string[];
}

export interface AuthorizeRequest {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  scopes: string[];
  request: Request;
}

export interface OAuthOptions {
  /** Shared OAuth registrations and grants. Requires atomic take. Defaults to a private MemoryStore. */
  store?: StateStore;
  /** Issuer identifier. Default: the site URL. */
  issuer?: string;
  /** Access token lifetime in ms. Default 1 hour. */
  accessTokenTtlMs?: number;
  /** Inactivity limit for each refresh token in ms. Default 30 days. Zero disables refresh. */
  refreshTokenTtlMs?: number;
  /** Absolute lifetime of a renewable grant in ms, including rotations. Defaults to refreshTokenTtlMs. */
  refreshFamilyTtlMs?: number;
  /** Authorization code lifetime in ms. Default 5 minutes. */
  codeTtlMs?: number;
  /**
   * Accept client metadata documents (CIMD): a client_id that is an https URL
   * is fetched, and the JSON document it serves (whose client_id must equal
   * the URL) supplies redirect_uris and client_name. Public clients only -
   * PKCE is still required.
   *
   * Default false: fetching a URL a client names is remote metadata loading,
   * so a host must opt in. When enabled, the fetch is bounded (https only,
   * no redirects, a deadline, a size limit, private hosts refused, and
   * `clientMetadataHosts` narrows it further when set).
   */
  allowClientMetadataDocuments?: boolean;
  /** When set, only these hosts may serve a client metadata document. */
  clientMetadataHosts?: string[];
  /**
   * Fetch used to retrieve metadata documents (tests, proxies). Default: a
   * built-in https transport that refuses to connect to a non-public
   * resolved address. A host-supplied fetch is the transport and is trusted
   * to enforce the same destination policy - the gateway cannot inspect the
   * connection it makes.
   */
  fetch?: typeof fetch;
  /**
   * Consent decision at /oauth/authorize: true grants the requested scopes
   * (already intersected with the server's supported scopes), a string[]
   * grants a subset of those scopes, false denies
   * (access_denied), a Response takes over (e.g. redirect to your login).
   * Return { subject, scopes? } with a trusted, stable account ID to preserve
   * ownership across grants. Boolean/array approvals are isolated per grant
   * and issue access tokens only, even if onRefresh is configured.
   * When omitted, a valid API key is required - and with no keys at all the
   * request is denied: OAuth never grants access by default.
   */
  onAuthorize?: (request: AuthorizeRequest) =>
    boolean | string[] | Response | { subject: string; scopes?: string[] }
    | Promise<boolean | string[] | Response | { subject: string; scopes?: string[] }>;
  /**
   * Recheck consent and current permissions for a hook-issued grant on rotation.
   * Return true only if all original scopes remain authorized for this subject.
   * Custom consent requires both a stable subject and this callback for renewal.
   */
  onRefresh?: (grant: { clientId: string; subject: string; scopes: string[] }) => boolean | Promise<boolean>;
  /**
   * Allow the wildcard '*' scope to be granted. Default false: '*' is only
   * meaningful to API keys that carry it, and handing it to OAuth clients
   * would silently widen every tool's scope check.
   */
  allowWildcardScope?: boolean;
}

export interface AuthOptions {
  /** Reject requests without a valid key on protocol endpoints (MCP, A2A). */
  required?: boolean;
  keys?: ApiKey[];
  /** OAuth 2.1 authorization server: PKCE code flow + dynamic client registration. */
  oauth?: OAuthOptions;
  /**
   * Your own bearer-token check, tried after API keys and the built-in OAuth
   * server. Return a Principal to accept, undefined to pass to the next step.
   */
  verify?: (token: string, req: Request) => Principal | undefined | Promise<Principal | undefined>;
  /**
   * Additional authenticators (JWT via JWKS, RFC 7662 introspection, anything
   * else) tried after `verify`, in order. The first principal wins.
   */
  authenticators?: Authenticator[];
  /**
   * This server's canonical resource URL(s) (RFC 8707 / RFC 9728). The built-in
   * OAuth server binds issued tokens to it and rejects `resource` parameters
   * outside the list. Default: the server's own issuer URL.
   */
  audience?: string | string[];
  /**
   * Authorization server(s) you already run (Entra, Okta, Keycloak, ...).
   * Advertised in /.well-known/oauth-protected-resource (RFC 9728) so agent
   * clients discover them; tokens from them are accepted through
   * `authenticators` (JWT via JWKS, introspection, ...). The built-in OAuth
   * server is a demo convenience - production deployments point here.
   */
  authorizationServer?: string | string[];
}

/**
 * One way to resolve a caller from a request. Return a Principal to accept the
 * request, or undefined to let the next authenticator try.
 */
export interface Authenticator {
  /** Short name for logs and audit events. */
  name?: string;
  authenticate(req: Request): Principal | undefined | Promise<Principal | undefined>;
}

export interface RateLimitOptions {
  /** Window length in ms. Default 60000. */
  windowMs?: number;
  /** Requests per window per verified principal, static key or anonymous IP. Default 120. */
  max?: number;
  /**
   * Shared counter backend. When set, the quota is enforced across every
   * instance that shares the store (one atomic counter per identity and
   * window); the in-process map is only a fallback while the store is
   * unavailable. Without it, each process enforces the limit on its own.
   */
  store?: import('./state.ts').StateStore;
  /**
   * Trust X-Forwarded-For / X-Real-IP for the client IP. Default false:
   * only a proxy you control should set those, otherwise rotating the
   * header gives every request a fresh bucket.
   */
  trustProxy?: boolean;
}

export interface CorsOptions {
  /** Exact browser origins. '*' grants CORS but does not authorize an additional MCP caller. */
  origins?: string[];
  /** Allow legacy private-network preflights from explicitly listed origins only. Default false. */
  allowPrivateNetwork?: boolean;
}

/** Who is calling, resolved from the API key or token. */
export interface Principal {
  /**
   * Stable identity for ownership and quota checks: `key:<hash8>`,
   * `oauth:<opaque digest>`, `jwt:<iss>#<sub>`, or an authority-bound
   * `introspect-user:<digest>:<sub>`, `introspect-username:<digest>:<username>`,
   * `introspect-client:<digest>:<client_id>`. Callers without a credential get
   * `anon:sess:<hash>` (transport session) / `anon:req:<uuid>` (per request).
   * Use the stable id and the tenant for ownership. Display names can overlap.
   */
  id: string;
  /** Human display name for audit events. Not an identity. */
  name: string;
  scopes: string[];
  anonymous: boolean;
  /** Tenant/account the identity belongs to, when the host's verifier knows it. */
  tenant?: string;
}

/** The result of the shared tool-call decision (gateway.decideToolCall). */
export type ToolCallDecision =
  | { allowed: true }
  | { allowed: false; reason: 'missing_scopes'; requiredScopes: string[] };

/** A human who may see and decide an approval. */
export interface Approver {
  id: string;
  name?: string;
  tenant?: string;
  scopes?: string[];
}

/** The parts of a pending approval an approver authenticator may see. */
export interface ApprovableRecord {
  id: string;
  tool: string;
  principalId: string;
  principalName: string;
  tenant?: string;
  args: unknown;
}

/** Structured event emitted for every request and tool call. */
export interface AuditEvent {
  type: 'request' | 'tool_call' | 'a2a_message' | 'approval';
  ts: string;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  agent?: string;
  tool?: string;
  /** Approval id - never the approval URL or the arguments. */
  approvalId?: string;
  ok?: boolean;
  /** A started tool call was cancelled or its caller disconnected. */
  cancelled?: boolean;
}

export type OnEvent = (event: AuditEvent) => void;

/** A tool call waiting on (or carrying) a human's decision. */
export interface ApprovalRequest {
  id: string;
  /** Absolute URL of the approval page - send this to a human. */
  url: string;
  tool: string;
  principal: Principal;
  arguments: unknown;
  expiresAt: number;
}

/** What a delivery channel learns about a pending approval. */
export interface ApprovalDelivery {
  id: string;
  /** Absolute URL of the approval page. */
  url: string;
  tool: string;
  principal: Principal;
  arguments: unknown;
}

/**
 * Consumer-defined delivery of an approval request (a Slack ping, an email,
 * a native MCP elicitation, ...). Return a tool result to control what the
 * agent sees next; return nothing to fall back to the approval link.
 */
export interface ApprovalChannel {
  name: string;
  deliver: (request: ApprovalDelivery) => HookToolResult | void | Promise<HookToolResult | void>;
}

/** Approval state in structuredContent, or in the result's error metadata for tools with outputSchema. */
export interface ApprovalNotice {
  id: string;
  url: string;
  tool: string;
  status: 'pending' | 'denied';
  /** The channel that delivered it ('link' is the built-in fallback). */
  channel: string;
}

export interface ApprovalOptions {
  /** Tools that need a human's approval first: names, ['*'], or a matcher. */
  require?: string[] | ((tool: string, principal: Principal) => boolean);
  /** How long an approval lives, in ms. Default 5 minutes. */
  ttlMs?: number;
  /** Maximum simultaneous pending approvals per principal. Default 10. */
  pendingLimit?: number;
  /** Path prefix of the approval page. Default '/approvals'. */
  path?: string;
  /** Called when a new approval is needed - deliver request.url to a human. */
  onRequest?: (request: ApprovalRequest) => void;
  /**
   * Where to deliver pending approvals, tried in order until one returns a
   * result. The agent always gets the approval link as the fallback.
   */
  channels?: ApprovalChannel[];
  /** Require the approver to be a different person from the requester. Default false. */
  separateRequester?: boolean;
  /**
   * Secret that signs the decision form (cross-site request protection). Set
   * it when several instances serve approvals; otherwise a random per-process
   * secret is used.
   */
  csrfSecret?: string;
  /** Plain-language summary of the material terms, shown before a decision. */
  describe?: (tool: string, args: unknown) => string;
  /**
   * Authenticate the human session for the approval page. When set, the page
   * and its POST require it: the link is navigation only, and an agent
   * credential alone is never enough. When unset the page is open - use that
   * only in development.
   */
  authenticateApprover?: (
    request: Request,
    record: ApprovableRecord,
  ) => Approver | undefined | Promise<Approver | undefined>;
  /**
   * Allow the approval page to record decisions with no authenticated
   * approver. Default false: without authenticateApprover a decision is
   * refused, because the agent that made the request also knows its link.
   * Set it only for local development.
   */
  allowAnonymousDecisions?: boolean;
}

export interface ToolContext {
  principal: Principal;
  request: Request;
  /**
   * Aborted when the caller cancels the request (MCP notifications/cancelled),
   * the connection drops, or the tool exceeds its timeoutMs. Long-running
   * handlers should pass it to fetch/db calls and stop on abort.
   */
  signal: AbortSignal;
  /**
   * Emit a progress notification while a tool runs. Only delivered when the
   * client sent _meta.progressToken and accepts an SSE response.
   */
  progress?: (progress: number, total?: number, message?: string) => void;
  /**
   * The request's `_meta` for this call (MCP `params._meta`), e.g. payment
   * credentials under 'org.paymentauth/credential'. Never tool arguments.
   */
  meta?: Record<string, unknown>;
}

/** A tool result as hooks see it (structurally what MCP returns). */
export interface HookToolResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  isError?: boolean;
  [key: string]: unknown;
}

/** What a hook learns about the call it is wrapping. */
export interface ToolCallHookContext {
  tool: string;
  /** The validated arguments the handler will receive. */
  args: unknown;
  principal: Principal;
}

/**
 * Lifecycle hooks around every MCP tool call, applied in this order:
 * beforeToolCall -> handler -> afterToolCall. A before hook that returns a
 * result short-circuits the handler; an after hook that returns one replaces
 * the result. Throwing turns the call into an isError result.
 */
export interface GatewayHooks {
  beforeToolCall?: (ctx: ToolCallHookContext) => HookToolResult | void | Promise<HookToolResult | void>;
  afterToolCall?: (ctx: ToolCallHookContext, result: HookToolResult) => HookToolResult | void | Promise<HookToolResult | void>;
}

export interface GatewayOptions {
  site: SiteInfo;
  /** Lifecycle hooks around tool calls (policy, caching, audit). */
  hooks?: GatewayHooks;
  /**
   * Validate JSON Schema arguments and declared structured outputs. Default:
   * the built-in subset in validate.ts. Standard Schema inputs validate themselves.
   */
  validator?: (schema: JsonSchema, value: unknown) => string | null;
  /** API keys and whether protocol endpoints require one. */
  auth?: AuthOptions;
  /** Per-client request limit. Off unless set. */
  rateLimit?: RateLimitOptions | false;
  /** CORS policy for browser agents (WebMCP). Default: no cross-origin grant; pass origins: ['*'] to opt in. */
  cors?: CorsOptions;
  /**
   * Return raw error messages to clients (tool errors, internal errors).
   * Default false: clients get a generic message so internal details
   * (hosts, paths, credentials in connection strings) never leak.
   */
  exposeErrors?: boolean;
  /** Audit hook: every request, tool call and A2A message, structured. */
  onEvent?: OnEvent;
  /** Optional MCP operation counters from createMcpAnalytics in /traffic. */
  mcpAnalytics?: import('./mcp-analytics.ts').McpAnalytics;
  /** AI Catalog surface (https://ai-catalog.io): extra entries and a spec version override. */
  aiCatalog?: {
    specVersion?: string;
    entries?: {
      identifier: string;
      type: string;
      url?: string;
      data?: unknown;
      displayName?: string;
      description?: string;
      tags?: string[];
      version?: string;
    }[];
  };
  /** MCP surface: server info, tools, resources and prompts exposed over Streamable HTTP at /mcp. */
  mcp?: import('./surfaces/mcp.ts').McpHandlers;
  /** Browser transport for /webmcp.js. Defaults to same-origin cookies and the full MCP result. */
  webMcp?: {
    credentials?: 'omit' | 'same-origin';
    /** 'structured' requires an object in structuredContent and throws on tool errors. */
    result?: 'raw' | 'structured';
  };
  /** A2A surface: skills advertised on the Agent Card and handlers for JSON-RPC methods. */
  a2a?: {
    /** Service provider and its public website, shown on both Agent Card versions. */
    provider?: { organization: string; url: string };
    /** Absolute URL of the public usage guide. */
    documentationUrl?: string;
    /** Advertise anonymous access on unscoped, open cards. This never changes authorization. */
    public?: boolean;
    skills?: import('./surfaces/a2a.ts').AgentSkill[];
    onMessage?: import('./surfaces/a2a.ts').A2AHandlers['onMessage'];
    onGetTask?: import('./surfaces/a2a.ts').A2AHandlers['onGetTask'];
    onCancelTask?: import('./surfaces/a2a.ts').A2AHandlers['onCancelTask'];
    store?: import('./surfaces/a2a.ts').A2ATaskStore;
    /** Scopes a caller needs for message/send and message/stream. */
    scopes?: string[];
    /** Who owns a task: callers can only read or cancel their own. */
    taskOwner?: (task: import('./surfaces/a2a.ts').A2ATask) => string | undefined;
  };
  /** Gateway state including approvals. Set auth.oauth.store and rateLimit.store separately. MCP sessions are local. */
  state?: StateStore;
  /** Gate tools behind a human approval before they run. */
  approvals?: ApprovalOptions;
  /** Prefix for every gateway route, including /.well-known/. Default ''. */
  basePath?: string;
  /**
   * Every tool must declare public: true or at least one scope by default.
   * Set requireExplicitPolicy to false temporarily while migrating a v2
   * gateway. Scoped tools and auth.required always need an identity source.
   * Invalid configurations throw ConfigurationError at registration.
   */
  access?: {
    requireExplicitPolicy?: boolean;
  };
  /**
   * Optional payment protocols (AP2, ACP, MPP) over the shared engine.
   * Absent: no payment routes, tools, providers or credentials.
   */
  payments?: import('./payments/surface.ts').PaymentsSurfaceOptions;
  /**
   * Generated public guides (/agents, /agents.md, rich /llms.txt). Off by
   * default: hosts that already publish these routes keep their own layout.
   * The renderers are exported for hosts that want the content elsewhere.
   */
  guides?: {
    /** Serve GET/HEAD /agents as an HTML guide. */
    agents?: boolean;
    /** Serve GET/HEAD /agents.md as a Markdown guide. */
    agentsMarkdown?: boolean;
    /** Render /llms.txt from the shared description (tools, facts, guide links). */
    llmsTxt?: boolean;
    /** Include X-Markdown-Tokens on Markdown guides, using the built-in or a custom estimator. */
    tokens?: MarkdownOptions['tokens'];
    /** Explicit host facts shown verbatim (escaped) in every guide. */
    facts?: { title: string; body: string }[];
  };
  /** Turn individual surfaces off. Everything is on by default. */
  surfaces?: Partial<{
    llmsTxt: boolean;
    aiCatalog: boolean;
    a2a: boolean;
    mcp: boolean;
  }>;
}

export interface ResolvedOptions {
  site: SiteInfo;
  hooks?: GatewayOptions['hooks'];
  validator?: GatewayOptions['validator'];
  basePath: string;
  surfaces: { llmsTxt: boolean; aiCatalog: boolean; a2a: boolean; mcp: boolean };
  guides?: {
    agents: boolean;
    agentsMarkdown: boolean;
    llmsTxt: boolean;
    tokens?: MarkdownOptions['tokens'];
    facts: { title: string; body: string }[];
  };
  a2a?: GatewayOptions['a2a'];
  mcp?: GatewayOptions['mcp'];
  webMcp?: GatewayOptions['webMcp'];
  aiCatalog?: GatewayOptions['aiCatalog'];
  auth?: AuthOptions;
  rateLimit?: RateLimitOptions;
  cors?: CorsOptions;
  state: StateStore;
  approvals?: ApprovalOptions;
  access?: GatewayOptions['access'];
  payments?: GatewayOptions['payments'];
  /**
   * Return raw error messages to clients (tool errors, internal errors).
   * Default false: clients get a generic message so internal details
   * (hosts, paths, credentials in connection strings) never leak.
   */
  exposeErrors?: boolean;
  onEvent?: OnEvent;
  /** Optional MCP operation counters from createMcpAnalytics in /traffic. */
  mcpAnalytics?: import('./mcp-analytics.ts').McpAnalytics;
}

/** Identity helper for typed configs: defineConfig({ ... }) gives full IntelliSense. */
// ── Standard Schema (https://standardschema.dev) ──────────────────────
// Structural types only: nothing here depends on Zod, Valibot, ArkType or
// any other library. A schema from any of them satisfies StandardSchemaV1.

export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> };

export interface StandardSchemaProps<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
  readonly types?: { readonly input: Input; readonly output: Output } | undefined;
}

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaProps<Input, Output>;
}

/** What a tool's inputSchema may be: plain JSON Schema or a Standard Schema. */
export type InputSchema = JsonSchema | StandardSchemaV1;

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return typeof value === 'object' && value !== null && '~standard' in value;
}

/** Handler args for a tool: the Standard Schema's output type, or `any` for JSON Schema. */
export type InferToolArgs<S> = S extends StandardSchemaV1<unknown, infer Output> ? Output : any;

export function defineConfig(options: GatewayOptions): GatewayOptions {
  return options;
}

export function resolveOptions(options: GatewayOptions): ResolvedOptions {
  return {
    site: options.site,
    hooks: options.hooks,
    validator: options.validator,
    basePath: (options.basePath ?? '').replace(/\/+$/, ''),
    a2a: options.a2a,
    mcp: options.mcp,
    webMcp: options.webMcp,
    aiCatalog: options.aiCatalog,
    auth: options.auth,
    rateLimit: options.rateLimit === false ? undefined : options.rateLimit,
    cors: options.cors,
    state: options.state ?? new MemoryStore(),
    approvals: options.approvals,
    access: { requireExplicitPolicy: options.access?.requireExplicitPolicy !== false },
    payments: options.payments,
    exposeErrors: options.exposeErrors === true,
    onEvent: options.onEvent,
    mcpAnalytics: options.mcpAnalytics,
    surfaces: {
      llmsTxt: options.surfaces?.llmsTxt ?? true,
      aiCatalog: options.surfaces?.aiCatalog ?? true,
      a2a: options.surfaces?.a2a ?? true,
      mcp: options.surfaces?.mcp ?? true,
    },
    guides: options.guides
      ? {
          agents: options.guides.agents === true,
          agentsMarkdown: options.guides.agentsMarkdown === true,
          llmsTxt: options.guides.llmsTxt === true,
          ...(options.guides.tokens !== undefined ? { tokens: options.guides.tokens } : {}),
          facts: options.guides.facts ?? [],
        }
      : undefined,
  };
}

// ── Small HTTP helpers shared by every surface ────────────────────────

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function text(body: string, contentType = 'text/plain; charset=utf-8'): Response {
  return new Response(body, { headers: { 'content-type': contentType } });
}

export function notFound(): Response {
  return json({ error: 'not_found' }, 404);
}

/** Join URL path segments without doubling or dropping slashes. */
export function joinPath(...parts: string[]): string {
  const joined = parts
    .filter(Boolean)
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
  return '/' + joined;
}
