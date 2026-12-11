import type { AgentGateway } from '../gateway.ts';
import { json, type ToolContext } from '../types.ts';
import { hasScopes } from '../middleware.ts';
import { validateJsonSchema } from '../validate.ts';

// ── MCP shapes (https://modelcontextprotocol.io, Streamable HTTP) ─────

import type { JsonSchema } from '../validate.ts';

export interface McpTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema & { type: 'object' };
  /** Scopes the caller's API key must carry, e.g. ['orders:read']. */
  scopes?: string[];
  handler: (args: any, ctx: ToolContext) => Promise<McpToolResult> | McpToolResult;
}

export interface McpToolResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: () => Promise<{ contents: { uri: string; mimeType?: string; text?: string }[] }> | { contents: { uri: string; mimeType?: string; text?: string }[] };
}

export interface McpPrompt {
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
}

interface ActiveStream {
  write: (message: string) => void;
  close: () => void;
}

interface Session {
  id: string;
  streams: Set<ActiveStream>;
  createdAt: number;
  /** Principal that initialized the session. Requests must present the same one. */
  principal: string;
}

export interface McpHandlers {
  serverInfo?: { name: string; version: string };
  tools?: McpTool[];
  resources?: McpResource[];
  prompts?: McpPrompt[];
}

// ── Version negotiation ──────────────────────────────────────────────

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_DEFAULT_VERSION = MCP_PROTOCOL_VERSIONS[0];

function negotiateVersion(requested: unknown): string {
  if (typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) return requested;
  return MCP_DEFAULT_VERSION;
}

// ── JSON-RPC helpers ─────────────────────────────────────────────────

function result(id: string | number | null, value: unknown, headers: Record<string, string> = {}): Response {
  return json({ jsonrpc: '2.0', id, result: value }, 200, headers);
}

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

function error(id: string | number | null, code: number, message: string, data?: unknown): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

export function mountMcp(gateway: AgentGateway, handlers: McpHandlers = {}): McpRuntime {
  const serverInfo = handlers.serverInfo ?? { name: 'agentgate', version: '0.1.0' };
  const tools = handlers.tools ?? [];
  const resources = handlers.resources ?? [];
  const prompts = handlers.prompts ?? [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const sessions = new Map<string, Session>();

  function ownsSession(sessionId: string, principal: string): boolean {
    const session = sessions.get(sessionId);
    return Boolean(session && session.principal === principal);
  }

  const MAX_SESSIONS = 1000;
  const SESSION_IDLE_MS = 3_600_000;
  const MAX_STREAMS_PER_SESSION = 5;

  function pruneSessions(): void {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, session] of sessions) {
      if (!session.streams.size && session.createdAt < cutoff) sessions.delete(id);
    }
    // Still over the cap: drop the oldest idle sessions.
    for (const id of sessions.keys()) {
      if (sessions.size <= MAX_SESSIONS) break;
      if (!sessions.get(id)!.streams.size) sessions.delete(id);
    }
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
  };

  const capabilities = {
    ...(tools.length ? { tools: { listChanged: false } } : {}),
    ...(resources.length ? { resources: { listChanged: false, subscribe: false } } : {}),
    ...(prompts.length ? { prompts: { listChanged: false } } : {}),
  };

  async function dispatch(
    body: any,
    principal: import('../types.ts').Principal,
    request: Request,
    progress: (progress: number, total?: number, message?: string) => void = () => {},
  ): Promise<Response> {
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? body.id : null;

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
        // Always mint a new id: a client-supplied one could address (or probe)
        // another caller's session.
        const sessionId = crypto.randomUUID();
        sessions.set(sessionId, { id: sessionId, streams: new Set(), createdAt: Date.now(), principal: principal.name });
        pruneSessions();
        return result(id, {
          protocolVersion: negotiateVersion(body.params?.protocolVersion),
          capabilities,
          serverInfo,
          instructions: `Agent endpoint for ${gateway.options.site.name}.`,
        }, { 'mcp-session-id': sessionId });
      }
      case 'ping':
        return result(id, {});
      case 'tools/list':
        return result(id, {
          tools: tools.map(({ handler, ...tool }) => tool),
        });
      case 'tools/call': {
        const name = body.params?.name;
        const tool = typeof name === 'string' ? byName.get(name) : undefined;
        if (!tool) return error(id, -32602, `Unknown tool: ${String(name)}`);
        const args = body.params?.arguments ?? {};
        const problem = validateJsonSchema(tool.inputSchema, args);
        if (problem) return error(id, -32602, `Invalid arguments for ${tool.name}: ${problem}`);
        if (!hasScopes(principal, tool.scopes)) {
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: false });
          return result(id, {
            content: [{ type: 'text', text: `Forbidden: this tool requires scope(s) ${tool.scopes!.join(', ')}` }],
            isError: true,
          });
        }
        try {
          const out = await tool.handler(args, { principal, request, progress });
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: !out.isError });
          return result(id, out);
        } catch (err) {
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: false });
          console.error(`[agentgate] tool ${tool.name} threw:`, err);
          const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Tool failed';
          return result(id, { content: [{ type: 'text', text }], isError: true });
        }
      }
      case 'resources/list':
        return result(id, {
          resources: resources.map(({ read, ...resource }) => resource),
        });
      case 'resources/read': {
        const uri = body.params?.uri;
        const resource = resources.find((r) => r.uri === uri);
        if (!resource) return error(id, -32602, `Unknown resource: ${String(uri)}`);
        try {
          return result(id, await resource.read());
        } catch (err) {
          console.error(`[agentgate] resource ${uri} threw:`, err);
          return error(id, -32603, gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error');
        }
      }
      case 'prompts/list':
        return result(id, {
          prompts: prompts.map(({ get, ...prompt }) => prompt),
        });
      case 'prompts/get': {
        const name = body.params?.name;
        const prompt = prompts.find((p) => p.name === name);
        if (!prompt) return error(id, -32602, `Unknown prompt: ${String(name)}`);
        try {
          return result(id, await prompt.get(body.params?.arguments ?? {}));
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
  gateway.route('POST', gateway.path('/mcp'), async (req: Request) => {
    const auth = gateway.requireAuth(req);
    if ('response' in auth) return auth.response;
    const sessionHeader = req.headers.get('mcp-session-id');
    if (sessionHeader && !ownsSession(sessionHeader, auth.principal.name)) return sessionNotFound();
    const versionHeader = req.headers.get('mcp-protocol-version');
    if (versionHeader && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(versionHeader)) {
      return badRequest(`Unsupported MCP-Protocol-Version: ${versionHeader}`);
    }
    let body: any;
    try {
      body = await req.json();
    } catch {
      return error(null, -32700, 'Parse error');
    }

    const progressToken = !Array.isArray(body) ? body?.params?._meta?.progressToken : undefined;
    // The client accepts either content type; stream only when there is
    // something to stream (progress notifications for a long-running call).
    if (progressToken !== undefined && (req.headers.get('accept') ?? '').includes('text/event-stream')) {
      const encoder = new TextEncoder();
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
            if (progressToken === undefined) return;
            write({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: value, ...(total === undefined ? {} : { total }), ...(message ? { message } : {}) },
            });
          };
          for (const item of Array.isArray(body) ? body : [body]) {
            const response = await dispatch(item, auth.principal, req, progress);
            if (response.status !== 202) write(await response.json());
          }
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        },
      });
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      });
    }

    if (Array.isArray(body)) {
      // JSON-RPC batching was removed in MCP 2025-06-18: refuse it once the
      // client has negotiated that version or later.
      if (versionHeader === '2025-06-18') {
        return error(null, -32600, `JSON-RPC batches are not supported in MCP ${versionHeader}`);
      }
      if (!body.length) return error(null, -32600, 'Invalid Request');
      const responses = await Promise.all(body.map((item) => dispatch(item, auth.principal, req)));
      const payloads = [];
      for (const res of responses) {
        if (res.status !== 202) payloads.push(await res.json());
      }
      // Only notifications/responses in the batch: 202, no body (spec).
      if (!payloads.length) return new Response(null, { status: 202 });
      return json(payloads);
    }
    return dispatch(body, auth.principal, req);
  });

  // Server-initiated messages: one long-lived SSE stream per session.
  gateway.route('GET', gateway.path('/mcp'), (req: Request) => {
    const auth = gateway.requireAuth(req);
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    if (!sessionId) return badRequest('Mcp-Session-Id header is required for the SSE stream');
    if (!(req.headers.get('accept') ?? '').includes('text/event-stream')) {
      return badRequest('Accept must include text/event-stream');
    }
    if (!ownsSession(sessionId, auth.principal.name)) return sessionNotFound();
    const session = sessions.get(sessionId)!;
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
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' },
    });
  });

  // Clients may end their session explicitly.
  gateway.route('DELETE', gateway.path('/mcp'), (req: Request) => {
    const auth = gateway.requireAuth(req);
    if ('response' in auth) return auth.response;
    const sessionId = req.headers.get('mcp-session-id');
    if (!sessionId || !ownsSession(sessionId, auth.principal.name)) return sessionNotFound();
    runtime.close(sessionId);
    return new Response(null, { status: 204 });
  });

  return runtime;
}
