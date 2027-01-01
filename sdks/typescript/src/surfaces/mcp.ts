import type { AgentGateway } from '../gateway.ts';
import { createToolCalls } from './mcp-tools.ts';
import { mediaPreferences } from '../accept.ts';
import { anonymousSessionId } from '../middleware.ts';
import { json, isStandardSchema, type InferToolArgs, type InputSchema, type ToolContext } from '../types.ts';
import { recordMcp, type McpOutcome } from '../mcp-analytics.ts';
import {
  badRequest, error, frame, messageId, objectValue, serveMcpPost, sessionNotFound, type McpMessage,
} from './mcp-http.ts';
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

const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';

function negotiateVersion(requested: unknown, extra: string[] = []): string {
  const versions = [...extra, ...MCP_PROTOCOL_VERSIONS] as readonly string[];
  if (typeof requested === 'string' && versions.includes(requested)) return requested;
  return extra[0] ?? MCP_DEFAULT_VERSION;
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
  const calls = createToolCalls(gateway, outcomes);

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

  async function dispatch(message: McpMessage): Promise<Response> {
    const { body, request, sessionId, modern } = message;
    if (typeof body.id === 'number' && !Number.isSafeInteger(body.id)) {
      return error(null, -32600, 'Numeric request ids must be safe integers');
    }
    const current = !modern && sessionId ? sessions.get(sessionId) : undefined;
    if (current) { current.inUse++; touch(current); }
    let response: Response | undefined;
    try {
      response = await handleMessage(message);
      return response;
    } finally {
      if (current) { current.inUse--; touch(current); }
      if (analytics) recordMcp(analytics, request, body, !!modern, response?.status === 202 ? 'cancelled'
        : (response && outcomes?.get(response)) ?? 'error');
    }
  }

  async function handleMessage(message: McpMessage): Promise<Response> {
    const { body, principal, sessionId, modern } = message;
    const id = messageId(body);
    const method = typeof body.method === 'string' ? body.method : '';
    const params = objectValue(body.params) ?? {};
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
        _meta: { ...objectValue(value._meta), [SERVER_INFO_META]: serverInfo },
      }, CACHEABLE.has(method) && !publicResult ? { vary: 'authorization, x-api-key', 'cache-control': 'private, no-store' } : {});
    };

    // Cancellation: abort the matching in-flight call; its own dispatch will
    // then answer 202 (a cancelled request gets no response, per MCP).
    if (body.method === 'notifications/cancelled') {
      const requestId = params.requestId;
      // Scoped to this caller's own connection: a request id means nothing
      // outside the principal and session that issued it, so one caller can
      // never abort another's work.
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        calls.cancel(message, requestId);
      }
      return new Response(null, { status: 202 });
    }

    // Notifications carry no id and expect no JSON-RPC response.
    if (typeof body.method === 'string' && body.id === undefined) {
      return new Response(null, { status: 202 });
    }
    // A client sending us a JSON-RPC response (e.g. to sampling) has nothing
    // to answer: 202, no body.
    if (body.jsonrpc === '2.0' && typeof body.method !== 'string' && ('result' in body || 'error' in body)) {
      return new Response(null, { status: 202 });
    }

    if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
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
        const negotiated = negotiateVersion(params.protocolVersion, gateway.options.mcp?.protocolVersions);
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
      case 'tools/call':
        return calls.run(message, params, id, respond);
      case 'resources/list':
        return respond({
          resources: gateway.registry.resources.list().filter(item => gateway.canRead(principal, item))
            .map(({ read, scopes, ...resource }) => resource),
        });
      case 'resources/read': {
        const uri = params.uri;
        const resource = typeof uri === 'string' ? gateway.registry.resources.get(uri) : undefined;
        if (!resource || !gateway.canRead(principal, resource)) return error(id, -32602, `Unknown resource: ${String(uri)}`);
        try {
          return respond(await resource.read());
        } catch (err) {
          console.error(`[agentgate] resource ${uri} threw:`, err);
          return error(id, -32603, gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error');
        }
      }
      case 'prompts/list':
        return respond({
          prompts: gateway.registry.prompts.list().filter(item => gateway.canRead(principal, item))
            .map(({ get, scopes, ...prompt }) => prompt),
        });
      case 'prompts/get': {
        const name = params.name;
        const prompt = typeof name === 'string' ? gateway.registry.prompts.get(name) : undefined;
        if (!prompt || !gateway.canRead(principal, prompt)) return error(id, -32602, `Unknown prompt: ${String(name)}`);
        try {
          const args = objectValue(params.arguments ?? {});
          if (!args) return error(id, -32602, 'Expected prompt arguments object');
          const missing = prompt.arguments?.find(arg => arg.required && (!Object.hasOwn(args, arg.name) || args[arg.name] == null));
          if (missing) return error(id, -32602, `Missing required argument for ${name}: ${missing.name}`);
          // Preserve the legacy prompt contract. Additional keys pass through
          // unchanged, and prompt handlers own per-field validation.
          return respond(await prompt.get(args as Record<string, string>));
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
    return serveMcpPost({
      request: req, principal: auth.principal, readJson, sessions, dispatch,
      extraVersions: gateway.options.mcp?.protocolVersions,
    });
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
