import type { AgentGateway } from '../gateway.ts';
import { stableStringify } from '../approval.ts';
import { mediaPreferences } from '../accept.ts';
import { anonymousSessionId } from '../middleware.ts';
import { json, isStandardSchema, type ApprovalNotice, type InferToolArgs, type InputSchema, type ToolContext } from '../types.ts';
import { validateJsonSchema, validateOutputSchema } from '../validate.ts';
import { recordMcp, type McpOutcome } from '../mcp-analytics.ts';
import { VERSION } from '../version.ts';

// ── MCP shapes (https://modelcontextprotocol.io, Streamable HTTP) ─────

import type { JsonSchema } from '../validate.ts';
import type { StandardSchemaV1 } from '../types.ts';

/**
 * MCP tool annotation hints (https://modelcontextprotocol.io). They describe
 * a tool to a model - what it touches, whether it is safe to repeat - and are
 * never consulted by authorization, approval or scope decisions.
 */
export interface McpToolAnnotations {
  /** Human-readable display name for the tool. */
  title?: string;
  /** The tool does not modify its environment. */
  readOnlyHint?: boolean;
  /** The tool may perform destructive updates. */
  destructiveHint?: boolean;
  /** Calling twice with the same arguments has no additional effect. */
  idempotentHint?: boolean;
  /** The tool interacts with an open world of external entities. */
  openWorldHint?: boolean;
}

export interface McpTool<S extends InputSchema = JsonSchema & { type: 'object' }> {
  name: string;
  /** Human-readable display name, advertised as `title` in tools/list. */
  title?: string;
  description?: string;
  inputSchema: S;
  /**
   * Checked after tool hooks. Mark output properties with 'x-agentgate-compact': 'omit'
   * to offer an automatic, opt-in compact result. Full responses stay the default.
   */
  outputSchema?: JsonSchema & { type: 'object' };
  /** MCP annotation hints. Descriptive only: they never change access policy. */
  annotations?: McpToolAnnotations;
  /** Scopes the caller's API key must carry, e.g. ['orders:read']. */
  scopes?: string[];
  /**
   * Explicitly public: callable without authentication, listed in public
   * discovery. The counterpart of scopes under access.requireExplicitPolicy.
   */
  public?: boolean;
  /** Abort the handler (via ctx.signal) after this many ms. Default 30000. */
  timeoutMs?: number;
  /** This tool always needs a human's approval, whatever the gateway matcher says. */
  requiresApproval?: boolean;
  handler: (args: InferToolArgs<S>, ctx: ToolContext) => Promise<McpToolResult> | McpToolResult;
}

export interface McpToolResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  isError?: boolean;
  /**
   * Turn this call into a JSON-RPC error instead of a result (e.g. MPP's
   * -32042 payment_required with the challenge in data).
   */
  error?: { code: number; message: string; data?: unknown };
  [key: string]: unknown;
}

export interface McpResource {
  /** All listed scopes are required for discovery and access. Omit for public access. */
  scopes?: string[];
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: () => Promise<{ contents: { uri: string; mimeType?: string; text?: string }[] }> | { contents: { uri: string; mimeType?: string; text?: string }[] };
}

export interface McpPrompt {
  /** All listed scopes are required for discovery and access. Omit for public access. */
  scopes?: string[];
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  get: (args: Record<string, string>) => Promise<{ messages: { role: string; content: { type: string; text: string } }[] }> | { messages: { role: string; content: { type: string; text: string } }[] };
}

/** Server-side control over open MCP sessions and streams. */
export interface McpRuntime {
  /** Live session ids. */
  ids(): string[];
  /** Send a JSON-RPC message to every open stream of one session. */
  send(sessionId: string, message: unknown): boolean;
  /** Send a message to every open stream of every session; returns streams written. */
  broadcast(message: unknown): number;
  /** Close a session and all its streams. */
  close(sessionId: string): boolean;
  /** End all streams and refuse new legacy sessions while the server drains. */
  closeAll(): void;
}

interface ActiveStream {
  write: (message: string) => void;
  close: () => void;
}

interface Session {
  id: string;
  streams: Set<ActiveStream>;
  lastUsed: number;
  touched: number;
  inUse: number;
  anonymous: boolean;
  /** Principal that initialized the session. Requests must present the same one. */
  principal: string;
  /** Version agreed at initialize. Requests on this session are served under it. */
  protocolVersion?: string;
}

export interface McpHandlers {
  serverInfo?: { name: string; version: string };
  /** Maximum legacy sessions per process. Defaults to 1000. */
  maxSessions?: number;
  /** Per-principal legacy sessions. All anonymous visitors share one group. Defaults to 100. */
  maxSessionsPerPrincipal?: number;
  /** Additional exact destination authorities (host or host:port) for this MCP endpoint. */
  allowedHosts?: readonly string[];
  /** Public guidance shared by initialize and server/discover. Blank values use the site default. */
  instructions?: string;
  /**
   * Where the host publishes the standard MCP connection card (SEP-2127).
   * The AI catalog advertises this URL; the gateway serves its own card at
   * /mcp/server-card and /.well-known/mcp/server-card.json regardless when
   * the catalog is enabled. Absolute, or relative to the gateway root
   * (a leading / resolves from the origin, so include any base path).
   */
  serverCardUrl?: string;
  /**
   * Extra protocol revisions to serve, newest first, ahead of the built-in
   * MCP_PROTOCOL_VERSIONS. Lets a host adopt a new revision without forking
   * the surface; unknown requested versions still fall back to the default.
   */
  protocolVersions?: string[];
  /** Registered into the gateway registry at startup (see AgentGateway.registry). */
  tools?: McpTool<any>[];
  resources?: McpResource[];
  prompts?: McpPrompt[];
  /**
   * Convert a Standard Schema to JSON Schema for tools/list and WebMCP.
   * Optional: without it a Standard Schema is advertised as `{ type: 'object' }`
   * and arguments are still validated against the original schema.
   */
  jsonSchema?: (schema: StandardSchemaV1) => JsonSchema;
}

function formatIssuePath(path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string {
  return path
    .map((segment) => String(typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment))
    .join('.');
}

/** Validate tool arguments against either kind of schema; returns the parsed value on success. */
async function validateToolArguments(
  schema: InputSchema,
  args: unknown,
  jsonValidator: (schema: JsonSchema, value: unknown) => string | null = validateJsonSchema,
): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  if (isStandardSchema(schema)) {
    const outcome = await schema['~standard'].validate(args);
    if (outcome.issues) {
      const message = outcome.issues
        .map((issue) => (issue.path?.length ? `${formatIssuePath(issue.path)}: ${issue.message}` : issue.message))
        .join('; ');
      return { ok: false, message };
    }
    return { ok: true, value: outcome.value };
  }
  const problem = jsonValidator(schema, args);
  return problem ? { ok: false, message: problem } : { ok: true, value: args };
}

/**
 * The JSON Schema to advertise in tools/list and WebMCP. A Standard Schema is converted
 * with the mcp.jsonSchema option when provided, else advertised permissively.
 */
export function toolJsonSchema(schema: InputSchema, convert?: (schema: StandardSchemaV1) => JsonSchema): JsonSchema {
  if (!isStandardSchema(schema)) return schema;
  return convert?.(schema) ?? { type: 'object' };
}

// ── Version negotiation ──────────────────────────────────────────────

import { MCP_DEFAULT_VERSION, MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, isModernMcpVersion } from '../mcp-versions.ts';
export { MCP_DEFAULT_VERSION, MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, isModernMcpVersion };

const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';

/** Decode the `=?base64?…?=` header sentinel (Streamable HTTP value encoding). */
function decodeHeaderValue(value: string): string {
  const match = /^=\?base64\?(.*)\?=$/.exec(value);
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : value;
}

function negotiateVersion(requested: unknown, extra: string[] = []): string {
  const versions = [...extra, ...MCP_PROTOCOL_VERSIONS] as readonly string[];
  if (typeof requested === 'string' && versions.includes(requested)) return requested;
  return extra[0] ?? MCP_DEFAULT_VERSION;
}

// ── JSON-RPC helpers ─────────────────────────────────────────────────

/** One SSE frame carrying a JSON-RPC message (MCP Streamable HTTP). */
function frame(message: unknown): string {
  return `event: message\ndata: ${JSON.stringify(message)}\n\n`;
}

function sessionNotFound(): Response {
  return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }, 404);
}

function badRequest(message: string): Response {
  return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }, 400);
}

/** MCP 2026-07-28: required HTTP headers are missing or disagree with the body. */
function headerMismatch(message: string, id: string | number | null = null): Response {
  return json({ jsonrpc: '2.0', id, error: { code: -32020, message } }, 400);
}

/** MCP 2026-07-28: a request is missing required per-request metadata. */
function invalidModernParams(message: string, id: string | number | null = null): Response {
  return json({ jsonrpc: '2.0', id, error: { code: -32602, message } }, 400);
}

function error(id: string | number | null, code: number, message: string, data?: unknown): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function responseMetadata(value: unknown): object {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function mountMcp(gateway: AgentGateway, handlers: McpHandlers = {}): McpRuntime {
  const analytics = gateway.options.mcpAnalytics;
  // Keep the final outcome beside the response, including in cancellation races.
  // A losing tool promise must never count again or change the winner's outcome.
  const outcomes = analytics ? new WeakMap<Response, McpOutcome>() : undefined;
  function result(id: string | number | null, value: Record<string, unknown>, headers: Record<string, string> = {}): Response {
    const response = json({ jsonrpc: '2.0', id, result: value }, 200, headers);
    outcomes?.set(response, value.resultType === 'input_required' ? 'pending'
      : value.isError || value.error ? 'error' : 'success');
    return response;
  }
  const serverInfo = handlers.serverInfo ?? { name: 'agentgate', version: VERSION };
  const baseInstructions = handlers.instructions?.trim() || `Agent endpoint for ${gateway.options.site.name}.`;
  function instructions(): string {
    // server/discover is publicly cacheable. Protected tools describe their
    // options only in the caller-specific listing. Re-read after late plugins.
    const hints = gateway.registry.tools.list()
      .filter(tool => tool.public === true && !tool.scopes?.length && gateway.compactFormat(tool))
      .map(tool => `For ${tool.name}, use responseMode: "compact" for a smaller result or omit it for full details.`);
    return [baseInstructions, ...hints].join('\n');
  }
  // Tools, resources and prompts live in the gateway registry (the config is
  // registered at startup) and every surface reads it per request, so
  // registrations made after startup are served immediately.
  const sessions = new Map<string, Session>();
  // HTTP clients can reuse ids across independent connections. Cancel only
  // an unambiguous call, preserving the id's JSON type and the caller/session.
  const inflight = new Map<string, Set<AbortController>>();
  const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
  const inflightKey = (principalId: string, sessionId: string | undefined, id: string | number | null) =>
    JSON.stringify([principalId, sessionId, id]);

  async function withinCall(
    key: string, request: Request, scope: AbortSignal | undefined, timeoutMs: number,
    onInterrupt: (timedOut: boolean) => Response, run: (signal: AbortSignal, startTimer: () => void) => Promise<Response>,
  ): Promise<Response> {
    const controller = new AbortController();
    const { signal } = controller;
    const group = inflight.get(key) ?? new Set<AbortController>();
    group.add(controller);
    inflight.set(key, group);
    const disconnect = () => controller.abort('disconnect');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startTimer = () => { timer = setTimeout(() => controller.abort('timeout'), timeoutMs); };
    let interrupt!: () => void;
    const interrupted = new Promise<Response>(resolve => {
      interrupt = () => resolve(onInterrupt(signal.reason === 'timeout'));
      signal.addEventListener('abort', interrupt, { once: true });
    });
    request.signal?.addEventListener('abort', disconnect, { once: true });
    scope?.addEventListener('abort', disconnect, { once: true });
    try {
      if (request.signal?.aborted || scope?.aborted) {
        disconnect();
        return await interrupted;
      }
      // A handler may ignore cancellation. Release the transport promptly,
      // and check signal.aborted before every subsequent stage of the call.
      return await Promise.race([interrupted, run(signal, startTimer)]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', interrupt);
      request.signal?.removeEventListener('abort', disconnect);
      scope?.removeEventListener('abort', disconnect);
      group.delete(controller);
      if (group.size === 0) inflight.delete(key);
    }
  }

  function ownsSession(sessionId: string, principal: string): boolean {
    const session = sessions.get(sessionId);
    return Boolean(session && session.principal === principal);
  }

  const MAX_SESSIONS = handlers.maxSessions ?? 1000;
  const MAX_PER_PRINCIPAL = handlers.maxSessionsPerPrincipal ?? 100;
  if (![MAX_SESSIONS, MAX_PER_PRINCIPAL].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('MCP session limits must be positive integers');
  }
  let sequence = 0;
  let draining = false;
  const SESSION_IDLE_MS = 3_600_000;
  const MAX_STREAMS_PER_SESSION = 5;

  // ── MRTR approval continuations (MCP 2026-07-28) ────────────────────
  // The requestState is an opaque single-use token; the record behind it
  // binds the retry to one principal, tool and argument set. It is NOT an
  // authorization: on retry the approval store is re-read, and only a human
  // decision recorded there can let the call proceed.
  const MRTR_TTL_SECONDS = 600;
  const mrtrKey = (token: string) => `mcp:mrtr:${token}`;
  const argsFingerprint = (args: unknown) => stableStringify(args ?? {});

  interface MrtrRecord {
    principal: string;
    tool: string;
    args: string;
    approvalId: string;
  }

  async function mintRequestState(principal: string, tool: string, args: unknown, approvalId: string): Promise<string | undefined> {
    const store = gateway.options.state;
    if (!store) return undefined;
    const token = crypto.randomUUID();
    await store.set<MrtrRecord>(mrtrKey(token), { principal, tool, args: argsFingerprint(args), approvalId }, MRTR_TTL_SECONDS);
    return token;
  }

  async function redeemRequestState(token: unknown): Promise<MrtrRecord | undefined> {
    const store = gateway.options.state;
    if (!store || typeof token !== 'string' || !token) return undefined;
    return store.take<MrtrRecord>(mrtrKey(token));
  }

  function touch(session: Session): void {
    session.lastUsed = Date.now();
    session.touched = ++sequence;
  }

  // Only evict an idle session belonging to this group. Existing streams and
  // outstanding tool calls must survive churn from a different principal.
  function reserveSession(principal: import('../types.ts').Principal): boolean {
    if (draining) return false;
    const cutoff = Date.now() - SESSION_IDLE_MS;
    let count = 0;
    let idle: Session | undefined;
    for (const [id, session] of sessions) {
      const busy = !!(session.streams.size || session.inUse);
      if (!busy && session.lastUsed < cutoff) {
        sessions.delete(id);
        continue;
      }
      if (session.anonymous !== principal.anonymous || (!principal.anonymous && session.principal !== principal.id)) continue;
      count++;
      if (!busy && (!idle || idle.touched > session.touched)) idle = session;
    }
    if (count < MAX_PER_PRINCIPAL && sessions.size < MAX_SESSIONS) return true;
    return !!idle && sessions.delete(idle.id);
  }

  const runtime: McpRuntime = {
    ids: () => [...sessions.keys()],
    send(sessionId, message) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      for (const stream of session.streams) stream.write(frame(message));
      return true;
    },
    broadcast(message) {
      let written = 0;
      for (const session of sessions.values()) {
        for (const stream of session.streams) {
          stream.write(frame(message));
          written += 1;
        }
      }
      return written;
    },
    close(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      for (const stream of session.streams) stream.close();
      sessions.delete(sessionId);
      return true;
    },
    closeAll() {
      draining = true;
      for (const id of sessions.keys()) runtime.close(id);
    },
  };

  const capabilities = () => ({
    ...(gateway.registry.tools.size ? { tools: { listChanged: false } } : {}),
    ...(gateway.registry.resources.size ? { resources: { listChanged: false, subscribe: false } } : {}),
    ...(gateway.registry.prompts.size ? { prompts: { listChanged: false } } : {}),
  });

  async function dispatch(...args: Parameters<typeof handleMessage>): Promise<Response> {
    const [body, , request, , sessionId, , modern] = args;
    if (typeof body?.id === 'number' && !Number.isSafeInteger(body.id)) {
      return error(null, -32600, 'Numeric request ids must be safe integers');
    }
    const current = !modern && sessionId ? sessions.get(sessionId) : undefined;
    if (current) { current.inUse++; touch(current); }
    let response: Response | undefined;
    try {
      response = await handleMessage(...args);
      return response;
    } finally {
      if (current) { current.inUse--; touch(current); }
      if (analytics) recordMcp(analytics, request, body, !!modern, response?.status === 202 ? 'cancelled'
        : (response && outcomes?.get(response)) ?? 'error');
    }
  }

  async function handleMessage(
    body: any,
    principal: import('../types.ts').Principal,
    request: Request,
    progress: (progress: number, total?: number, message?: string) => void = () => {},
    sessionId?: string,
    scope?: AbortSignal,
    modern = false,
    clientCapabilities: Record<string, any> = {},
  ): Promise<Response> {
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? body.id : null;
    const method = typeof body?.method === 'string' ? body.method : '';
    /**
     * Modern (2026-07-28) results carry resultType, server identity in _meta
     * and cache hints on the cacheable verbs. Legacy results are untouched.
     */
    const CACHEABLE = new Set(['server/discover', 'tools/list', 'resources/list', 'resources/read', 'resources/templates/list', 'prompts/list']);
    const respond = (value: Record<string, unknown>): Response => {
      if (!modern) return result(id, value);
      const publicResult = method === 'server/discover';
      // Everything else that is cacheable is caller-specific (tool and
      // resource lists are filtered per principal), so the response also
      // varies on the credential: a shared cache never hands one caller's
      // discovery to another.
      return result(id, {
        resultType: 'complete',
        ...value,
        ...(CACHEABLE.has(method) ? { ttlMs: publicResult ? 3_600_000 : 60_000, cacheScope: publicResult ? 'public' : 'private' } : {}),
        _meta: { ...responseMetadata(value._meta), [SERVER_INFO_META]: serverInfo },
      }, CACHEABLE.has(method) && !publicResult ? { vary: 'authorization, x-api-key', 'cache-control': 'private, no-store' } : {});
    };

    // Cancellation: abort the matching in-flight call; its own dispatch will
    // then answer 202 (a cancelled request gets no response, per MCP).
    if (body?.method === 'notifications/cancelled') {
      const requestId = body.params?.requestId;
      // Scoped to this caller's own connection: a request id means nothing
      // outside the principal and session that issued it, so one caller can
      // never abort another's work.
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        const group = inflight.get(inflightKey(principal.id, modern ? undefined : sessionId, requestId));
        if (group?.size === 1) group.values().next().value?.abort('cancelled');
      }
      return new Response(null, { status: 202 });
    }

    // Notifications carry no id and expect no JSON-RPC response.
    if (typeof body?.method === 'string' && body.id === undefined) {
      return new Response(null, { status: 202 });
    }
    // A client sending us a JSON-RPC response (e.g. to sampling) has nothing
    // to answer: 202, no body.
    if (body && body.jsonrpc === '2.0' && typeof body.method !== 'string' && ('result' in body || 'error' in body)) {
      return new Response(null, { status: 202 });
    }

    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return error(id, -32600, 'Invalid Request');
    }

    switch (body.method) {
      case 'initialize': {
        // Removed in MCP 2026-07-28: modern requests are self-describing.
        if (modern) return error(id, -32601, `Method not found: initialize (removed in MCP ${MCP_MODERN_VERSION})`);
        // Always mint a new id: a client-supplied one could address (or probe)
        // another caller's session.
        if (!reserveSession(principal)) return error(id, -32000, 'Maximum active sessions reached');
        const sessionId = crypto.randomUUID();
        const negotiated = negotiateVersion(body.params?.protocolVersion, gateway.options.mcp?.protocolVersions);
        // The session is the anonymous caller's identity thereafter: bind it
        // to the session-derived id, not to a shared 'anon' label, or every
        // anonymous visitor would own every anonymous session.
        const owner = principal.anonymous ? anonymousSessionId(sessionId) : principal.id;
        sessions.set(sessionId, { id: sessionId, streams: new Set(), lastUsed: Date.now(), touched: ++sequence,
          inUse: 0, anonymous: principal.anonymous, principal: owner, protocolVersion: negotiated });
        return result(id, {
          protocolVersion: negotiated,
          capabilities: capabilities(),
          serverInfo,
          instructions: instructions(),
        }, { 'mcp-session-id': sessionId });
      }
      case 'server/discover': {
        if (!modern) return error(id, -32601, 'Method not found: server/discover (MCP 2026-07-28 and later)');
        return respond({
          supportedVersions: [...(gateway.options.mcp?.protocolVersions ?? []), ...MCP_PROTOCOL_VERSIONS],
          capabilities: capabilities(),
          instructions: instructions(),
        });
      }
      case 'ping':
        if (modern) return error(id, -32601, `Method not found: ping (removed in MCP ${MCP_MODERN_VERSION})`);
        return result(id, {});
      case 'tools/list':
        return respond({
          tools: gateway.visibleTools(principal).map(({ handler, ...tool }) => ({
            ...tool,
            inputSchema: toolJsonSchema(tool.inputSchema, handlers.jsonSchema),
          })),
        });
      case 'tools/call': {
        const name = body.params?.name;
        const tool = typeof name === 'string' ? gateway.registry.tools.get(name) : undefined;
        if (!tool || !gateway.decideToolCall(principal, tool).allowed) {
          if (tool) gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: false });
          return error(id, -32602, `Unknown tool: ${String(name)}`);
        }
        // Some MCP clients validate any structuredContent against outputSchema,
        // even on failures. Keep machine-readable error details outside success data.
        const toolReply = (value: McpToolResult): Response => {
          if (!tool.outputSchema || !value.isError || value.structuredContent === undefined) return respond(value);
          const { structuredContent, _meta, ...rest } = value;
          return respond({
            ...rest, _meta: { ...responseMetadata(_meta), 'io.github.bdbrown4.agentgate/errorData': structuredContent },
          });
        };
        let args = body.params?.arguments ?? {};
        const format = gateway.compactFormat(tool);
        let compact = false;
        if (format && typeof args === 'object' && !Array.isArray(args) && Object.hasOwn(args, 'responseMode')) {
          const { responseMode, ...businessArgs } = args;
          if (responseMode !== 'full' && responseMode !== 'compact') {
            return error(id, -32602, 'responseMode must be "full" or "compact".');
          }
          compact = responseMode === 'compact';
          args = businessArgs;
        }

        const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
        let finished = false;
        const audit = (ok: boolean, cancelled = false) => {
          if (finished) return;
          finished = true;
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok, ...(cancelled ? { cancelled } : {}) });
        };
        const onInterrupt = (timeout: boolean) => {
          audit(false, !timeout);
          if (!timeout) return new Response(null, { status: 202 });
          return respond({ content: [{ type: 'text', text: `Tool timed out after ${timeoutMs}ms` }], isError: true });
        };
        return withinCall(inflightKey(principal.id, modern ? undefined : sessionId, id), request, scope, timeoutMs, onInterrupt, async (signal, startTimer) => {
          const stopped = () => new Response(null, { status: 202 });
          const checkCurrent = (): Response | undefined => {
            if (signal.aborted) return stopped();
            if (gateway.registry.tools.get(name) !== tool) return error(id, -32602, `Unknown tool: ${name}`);
            try {
              gateway.assertToolPolicyUnchanged(tool);
            } catch (err) {
              audit(false);
              const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Tool policy changed after registration; refusing to run it';
              return respond({ content: [{ type: 'text', text }], isError: true });
            }
            if (!gateway.decideToolCall(principal, tool).allowed) return error(id, -32602, `Unknown tool: ${name}`);
          };
          let checked: Awaited<ReturnType<typeof validateToolArguments>>;
          try {
            checked = await validateToolArguments(tool.inputSchema, args, gateway.options.validator);
          } catch (err) {
            if (signal.aborted) return stopped();
            audit(false);
            return error(id, -32603, gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error');
          }
          // A plugin can retire or replace a tool during an asynchronous stage.
          let refused = checkCurrent();
          if (refused) return refused;
          if (!checked.ok) return error(id, -32602, `Invalid arguments for ${tool.name}: ${checked.message}`);
          const policy = gateway.registeredPolicy(tool);
          if (gateway.approvals && (policy.requiresApproval || gateway.approvals.isRequired(tool.name, principal))) {
            let approval: Awaited<ReturnType<typeof gateway.approvals.check>>;
            // Modern continuation: requestState is single-use and bound to this
            // principal, tool and argument set. It is only a hint that a prompt
            // happened - the human's decision is re-read from the approval store.
            const requestState = modern ? await redeemRequestState(body.params?.requestState) : undefined;
            if (signal.aborted) return stopped();
            if (modern && body.params?.requestState !== undefined && !requestState) {
              return error(id, -32602, 'Unknown, expired or already-used requestState: retry the original call');
            }
            if (requestState && (requestState.principal !== principal.id || requestState.tool !== tool.name || argsFingerprint(JSON.parse(requestState.args)) !== argsFingerprint(checked.value))) {
              return error(id, -32602, 'requestState does not match this principal, tool and arguments');
            }
            const elicitation = modern ? body.params?.inputResponses?.approval : undefined;
            if (elicitation?.action === 'decline' || elicitation?.action === 'cancel') {
              audit(false);
              return respond({ content: [{ type: 'text', text: 'Approval declined: the call was not executed.' }], isError: true });
            }
            try {
              approval = await gateway.approvals.check(principal, tool.name, checked.value);
            } catch {
              // Authorization state is unavailable: fail closed, write nothing.
              audit(false);
              return respond({
                content: [{ type: 'text', text: 'Approval service unavailable; the call was not executed. Try again later.' }],
                isError: true,
              });
            }
            refused = checkCurrent();
            if (refused) return refused;
            if (approval.kind === 'pending') {
              audit(false);
              if (modern && clientCapabilities?.elicitation) {
                const nextState = await mintRequestState(principal.id, tool.name, checked.value, approval.id);
                if (signal.aborted) return stopped();
                if (nextState) {
                  return respond({
                    resultType: 'input_required',
                    inputRequests: {
                      approval: {
                        method: 'elicitation/create',
                        params: {
                          mode: 'form',
                          message: `Approve ${tool.name}? It will run with your permissions. The human must decide at ${approval.url} - answering here alone does not authorize it. Arguments: ${argsFingerprint(checked.value).slice(0, 300)}`,
                          requestedSchema: {
                            type: 'object',
                            properties: { decision: { type: 'string', enum: ['approve', 'deny'], title: 'Decision' } },
                            required: ['decision'],
                          },
                        },
                      },
                    },
                    requestState: nextState,
                  });
                }
              }
              const notice: ApprovalNotice = { id: approval.id, url: approval.url, tool: tool.name, status: 'pending', channel: 'link' };
              let delivered: McpToolResult | void = undefined;
              for (const channel of gateway.options.approvals?.channels ?? []) {
                try {
                  delivered = await channel.deliver({ id: approval.id, url: approval.url, tool: tool.name, principal, arguments: JSON.parse(argsFingerprint(checked.value)) });
                } catch (err) {
                  console.error(`[agentgate] approval channel ${channel.name} threw:`, err);
                  delivered = undefined;
                }
                if (signal.aborted) return stopped();
                if (delivered) {
                  notice.channel = channel.name;
                  break;
                }
              }
              const base = delivered ?? {
                content: [{ type: 'text', text: `Approval required: open ${approval.url} and approve, then retry this call.` }],
                isError: true,
              };
              const structured = { ...(base.structuredContent as Record<string, unknown> | undefined), approval: notice };
              const pending = toolReply({ ...base, ...(tool.outputSchema && { isError: true }), structuredContent: structured });
              outcomes?.set(pending, 'pending');
              return pending;
            }
            if (approval.kind === 'denied') {
              audit(false);
              const notice: ApprovalNotice = {
                id: approval.id,
                url: gateway.approvals.url(approval.id),
                tool: tool.name,
                status: 'denied',
                channel: 'link',
              };
              return toolReply({
                content: [{ type: 'text', text: 'Approval denied: a human rejected this call.' }],
                isError: true,
                structuredContent: { approval: notice },
              });
            }
          }
          startTimer();
          const hookCtx = { tool: tool.name, args: checked.value, principal };
          const hookError = (err: unknown): Response => {
            audit(false);
            console.error(`[agentgate] hook for ${tool.name} threw:`, err);
            const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Hook failed';
            return respond( { content: [{ type: 'text', text }], isError: true });
          };
          try {
            let early: McpToolResult | void;
            try {
              early = await gateway.options.hooks?.beforeToolCall?.(hookCtx);
            } catch (err) {
              return signal.aborted ? stopped() : hookError(err);
            }
            refused = checkCurrent();
            if (refused) return refused;
            const out = early ?? await tool.handler(checked.value, {
              principal, request, signal, meta: body.params?._meta,
              progress: (...args) => { if (!signal.aborted) progress(...args); },
            });
            if (signal.aborted) return stopped();
            let final = out;
            try {
              final = (await gateway.options.hooks?.afterToolCall?.(hookCtx, final)) ?? final;
            } catch (err) {
              return signal.aborted ? stopped() : hookError(err);
            }
            if (signal.aborted) return stopped();
            if (tool.outputSchema && !final.isError && !final.error) {
              // Check the actual JSON representation (e.g. omitted undefined fields
              // and serialized dates), including results supplied by either hook.
              const wire: McpToolResult = JSON.parse(JSON.stringify(final));
              const data = wire.structuredContent;
              const invalidOutput = (reason: 'invalid' | 'limit') => {
                if (reason === 'limit') console.warn(`[agentgate] tool ${tool.name}: output validation exceeded its work limit`);
                const text = reason === 'limit'
                  ? 'Tool result withheld because output validation exceeded its work limit.'
                  : 'Tool result did not match its output schema.';
                audit(false);
                return respond({ isError: true, content: [{ type: 'text', text }] });
              };
              // Validate the full result even when the caller will see fewer fields.
              if (!data || typeof data !== 'object' || Array.isArray(data)) return invalidOutput('invalid');
              const failure = validateOutputSchema(format?.full ?? tool.outputSchema, data, gateway.options.validator);
              if (failure) return invalidOutput(failure);
              if (format && compact) {
                const projected = format.project(data as Record<string, unknown>);
                const compactFailure = validateOutputSchema(format.schema, projected, gateway.options.validator);
                if (compactFailure) return invalidOutput(compactFailure);
                wire.structuredContent = projected;
                // A stale text copy or image attachment defeats the requested compact result.
                wire.content = [{ type: 'text', text: JSON.stringify(projected) }];
              }
              final = wire;
            }
            audit(!final.isError && !final.error);
            if (final.error) return error(id, final.error.code, final.error.message, final.error.data);
            return toolReply(final);
          } catch (err) {
            if (signal.aborted) return stopped();
            audit(false);
            console.error(`[agentgate] tool ${tool.name} threw:`, err);
            const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Tool failed';
            return respond( { content: [{ type: 'text', text }], isError: true });
          }
        });
      }
      case 'resources/list':
        return respond( {
          resources: gateway.registry.resources.list().filter(item => gateway.canRead(principal, item))
            .map(({ read, scopes, ...resource }) => resource),
        });
      case 'resources/read': {
        const uri = body.params?.uri;
        const resource = typeof uri === 'string' ? gateway.registry.resources.get(uri) : undefined;
        if (!resource || !gateway.canRead(principal, resource)) return error(id, -32602, `Unknown resource: ${String(uri)}`);
        try {
          return respond( await resource.read());
        } catch (err) {
          console.error(`[agentgate] resource ${uri} threw:`, err);
          return error(id, -32603, gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error');
        }
      }
      case 'prompts/list':
        return respond( {
          prompts: gateway.registry.prompts.list().filter(item => gateway.canRead(principal, item))
            .map(({ get, scopes, ...prompt }) => prompt),
        });
      case 'prompts/get': {
        const name = body.params?.name;
        const prompt = typeof name === 'string' ? gateway.registry.prompts.get(name) : undefined;
        if (!prompt || !gateway.canRead(principal, prompt)) return error(id, -32602, `Unknown prompt: ${String(name)}`);
        try {
          const args = body.params?.arguments ?? {};
          if (!args || typeof args !== 'object' || Array.isArray(args)) return error(id, -32602, 'Expected prompt arguments object');
          const missing = prompt.arguments?.find(arg => arg.required && (!Object.hasOwn(args, arg.name) || args[arg.name] == null));
          if (missing) return error(id, -32602, `Missing required argument for ${name}: ${missing.name}`);
          return respond(await prompt.get(args));
        } catch (err) {
          console.error(`[agentgate] prompt ${name} threw:`, err);
          return error(id, -32603, gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error');
        }
      }
      default:
        return error(id, -32601, `Method not found: ${body.method}`);
    }
  }

  // Streamable HTTP transport: POST carries every client message. The
  // response is JSON, or an SSE stream when the client accepts one.
  gateway.authRoute('POST', gateway.path('/mcp'), async (req, resolveAuth, readJson) => {
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    let body: any;
    try {
      body = await readJson();
    } catch {
      return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }

    // ── Era selection (MCP 2026-07-28 is stateless per-request metadata) ──
    const meta = !Array.isArray(body) ? body?.params?._meta : undefined;
    const metaVersion = meta?.[PROTOCOL_VERSION_META];
    const versionHeader = req.headers.get('mcp-protocol-version');
    const requestedVersion = versionHeader ?? (typeof metaVersion === 'string' ? metaVersion : undefined);
    const modern = typeof requestedVersion === 'string' && isModernMcpVersion(requestedVersion);
    const supportedVersions = () => [...(gateway.options.mcp?.protocolVersions ?? []), ...MCP_PROTOCOL_VERSIONS] as string[];
    const bodyId = typeof body?.id === 'string' || typeof body?.id === 'number' ? body.id : null;

    const sessionHeader = req.headers.get('mcp-session-id');
    // Sessions belong to the legacy era; a modern request ignores the header.
    if (!modern && sessionHeader && !ownsSession(sessionHeader, auth.principal.id)) return sessionNotFound();

    if (versionHeader && !supportedVersions().includes(versionHeader)) {
      if (modern) {
        return json({
          jsonrpc: '2.0',
          id: bodyId,
          error: { code: -32022, message: 'Unsupported protocol version', data: { supported: supportedVersions(), requested: versionHeader } },
        }, 400);
      }
      return badRequest(`Unsupported MCP-Protocol-Version: ${versionHeader}`);
    }

    let clientCapabilities: Record<string, any> = {};
    if (modern) {
      if (!versionHeader) return headerMismatch('MCP-Protocol-Version header is required');
      const caps = meta?.[CLIENT_CAPABILITIES_META];
      if (typeof metaVersion !== 'string' || caps === null || typeof caps !== 'object' || Array.isArray(caps)) {
        return invalidModernParams(
          `Invalid params: a ${requestedVersion} request must carry io.modelcontextprotocol/protocolVersion and io.modelcontextprotocol/clientCapabilities in _meta`,
          bodyId,
        );
      }
      if (metaVersion !== versionHeader) {
        return headerMismatch(`MCP-Protocol-Version header '${versionHeader}' does not match _meta protocolVersion '${metaVersion}'`, bodyId);
      }
      const methodHeader = req.headers.get('mcp-method');
      if (!methodHeader || methodHeader !== body?.method) {
        return headerMismatch(`Mcp-Method header '${methodHeader ?? ''}' does not match body method '${String(body?.method)}'`, bodyId);
      }
      const nameSource = body?.method === 'tools/call' ? body?.params?.name
        : body?.method === 'resources/read' ? body?.params?.uri
        : body?.method === 'prompts/get' ? body?.params?.name
        : undefined;
      if (nameSource !== undefined) {
        const nameHeader = req.headers.get('mcp-name');
        if (!nameHeader || decodeHeaderValue(nameHeader) !== nameSource) {
          return headerMismatch(`Mcp-Name header '${nameHeader ?? ''}' does not match body value '${String(nameSource)}'`, bodyId);
        }
      }
      clientCapabilities = caps as Record<string, any>;
    }

    const [sse, rpc] = mediaPreferences(req.headers.get('accept') || 'application/json', 'text/event-stream', 'application/json');
    if (!sse.quality && !rpc.quality) {
      // Reject before dispatch: a client may retry this request with a different Accept.
      return json({ jsonrpc: '2.0', id: bodyId, error: { code: -32000, message: 'Accept must allow application/json or text/event-stream' } }, 406, { vary: 'Accept' });
    }
    const progressToken = !Array.isArray(body) ? body?.params?._meta?.progressToken : undefined;
    // On a tie prefer JSON unless the caller explicitly accepts progress SSE.
    const streamReply = sse.quality > rpc.quality || (sse.quality === rpc.quality && sse.explicit && progressToken !== undefined);
    if (streamReply && progressToken !== undefined && body?.method === 'tools/call' && body.id !== undefined) {
      const encoder = new TextEncoder();
      // One abort scope per POST: a cancelled stream aborts the calls it started.
      const scope = new AbortController();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const write = (payload: unknown) => {
            try {
              controller.enqueue(encoder.encode(frame(payload)));
            } catch {
              /* client went away */
            }
          };
          const progress = (value: number, total?: number, message?: string) => {
            write({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: value, ...(total === undefined ? {} : { total }), ...(message ? { message } : {}) },
            });
          };
          const response = await dispatch(body, auth.principal, req, progress, sessionHeader ?? undefined, scope.signal, modern, clientCapabilities);
          if (response.status !== 202) write(await response.json());
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
        cancel() {
          scope.abort('disconnect');
        },
      });
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', vary: 'Accept' },
      });
    }

    // Without live tool progress we can dispatch first, preserving initialize's
    // session header, discovery's Vary and bodyless 202 acknowledgements.
    const reply = async (response: Response): Promise<Response> => {
      response.headers.append('vary', 'Accept');
      if (!streamReply || !response.body) return response;
      const payload = await response.json();
      const frames = Array.isArray(payload) ? payload.map(frame).join('') : frame(payload);
      response.headers.set('content-type', 'text/event-stream');
      response.headers.set('cache-control', 'no-cache');
      return new Response(frames, response);
    };

    if (Array.isArray(body)) {
      // JSON-RPC batching was removed in MCP 2025-06-18: refuse it once the
      // client has negotiated that version or later. The session's agreed
      // version counts even when the request carries no header.
      const sessionVersion = sessionHeader ? sessions.get(sessionHeader)?.protocolVersion : undefined;
      if (versionHeader && sessionVersion && versionHeader !== sessionVersion) {
        return badRequest(`MCP-Protocol-Version ${versionHeader} does not match the negotiated session version ${sessionVersion}`);
      }
      const effectiveVersion = versionHeader ?? sessionVersion;
      if (effectiveVersion && effectiveVersion >= '2025-06-18') {
        return reply(error(null, -32600, `JSON-RPC batches are not supported in MCP ${effectiveVersion}`));
      }
      if (!body.length || body.length > 256) return reply(error(null, -32600, 'Invalid or unsupported batch'));
      const responses = await Promise.all(body.map((item) => dispatch(item, auth.principal, req, undefined, sessionHeader ?? undefined, undefined, modern, clientCapabilities)));
      const payloads = [];
      for (const res of responses) {
        if (res.status !== 202) payloads.push(await res.json());
      }
      // Only notifications/responses in the batch: 202, no body (spec).
      if (!payloads.length) return new Response(null, { status: 202 });
      return reply(json(payloads));
    }
    return reply(await dispatch(body, auth.principal, req, undefined, sessionHeader ?? undefined, undefined, modern, clientCapabilities));
  });

  // Server-initiated messages: one long-lived SSE stream per session.
  gateway.authRoute('GET', gateway.path('/mcp'), async (req, resolveAuth) => {
    // The GET stream was removed in MCP 2026-07-28; legacy sessions still use it.
    const version = req.headers.get('mcp-protocol-version');
    if (version && isModernMcpVersion(version)) return new Response(null, { status: 405 });
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    if (!sessionId) return badRequest('Mcp-Session-Id header is required for the SSE stream');
    const [sse] = mediaPreferences(req.headers.get('accept'), 'text/event-stream', 'application/json');
    if (!sse.explicit || !sse.quality) {
      return badRequest('Accept must include text/event-stream');
    }
    if (!ownsSession(sessionId, auth.principal.id)) return sessionNotFound();
    const session = sessions.get(sessionId)!;
    touch(session);
    if (session.streams.size >= MAX_STREAMS_PER_SESSION) return badRequest('Too many open streams for this session');

    const encoder = new TextEncoder();
    let ping: ReturnType<typeof setInterval> | undefined;
    let entry: ActiveStream | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        entry = {
          write(message) {
            try {
              controller.enqueue(encoder.encode(message));
            } catch {
              /* stream already closed */
            }
          },
          close() {
            if (ping) clearInterval(ping);
            if (entry) session.streams.delete(entry);
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          },
        };
        session.streams.add(entry);
        entry.write(': connected\n\n');
        ping = setInterval(() => entry!.write(': ping\n\n'), 15_000);
        (ping as unknown as { unref?: () => void }).unref?.();
      },
      cancel() {
        if (ping) clearInterval(ping);
        if (entry) session.streams.delete(entry);
        touch(session);
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' },
    });
  });

  // Clients may end their session explicitly.
  gateway.authRoute('DELETE', gateway.path('/mcp'), async (req, resolveAuth) => {
    // Sessions were removed in MCP 2026-07-28.
    const version = req.headers.get('mcp-protocol-version');
    if (version && isModernMcpVersion(version)) return new Response(null, { status: 405 });
    const auth = await resolveAuth();
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    // Ownership policy for destructive lifecycle actions:
    // - Authenticated sessions: only the principal that created the session.
    // - Anonymous sessions: a session id is a shared bearer value, so two
    //   anonymous callers presenting it are indistinguishable and ownership
    //   cannot be established independently. Refuse (the MCP spec allows
    //   405) and let idle expiry end the session. See README "Ending a
    //   session".
    if (auth.principal.anonymous) return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
    if (!sessionId || !ownsSession(sessionId, auth.principal.id)) return sessionNotFound();
    runtime.close(sessionId);
    return new Response(null, { status: 204 });
  });

  return runtime;
}
