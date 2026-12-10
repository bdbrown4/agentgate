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

function result(id: string | number | null, value: unknown): Response {
  return json({ jsonrpc: '2.0', id, result: value });
}

function error(id: string | number | null, code: number, message: string, data?: unknown): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

export function mountMcp(gateway: AgentGateway, handlers: McpHandlers = {}): void {
  const serverInfo = handlers.serverInfo ?? { name: 'agentgate', version: '0.1.0' };
  const tools = handlers.tools ?? [];
  const resources = handlers.resources ?? [];
  const prompts = handlers.prompts ?? [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const capabilities = {
    ...(tools.length ? { tools: { listChanged: false } } : {}),
    ...(resources.length ? { resources: { listChanged: false, subscribe: false } } : {}),
    ...(prompts.length ? { prompts: { listChanged: false } } : {}),
  };

  async function dispatch(body: any, principal: import('../types.ts').Principal, request: Request): Promise<Response> {
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? body.id : null;

    // Notifications carry no id and expect no JSON-RPC response.
    if (typeof body?.method === 'string' && body.id === undefined) {
      return new Response(null, { status: 202 });
    }

    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return error(id, -32600, 'Invalid Request');
    }

    switch (body.method) {
      case 'initialize':
        return result(id, {
          protocolVersion: negotiateVersion(body.params?.protocolVersion),
          capabilities,
          serverInfo,
          instructions: `Agent endpoint for ${gateway.options.site.name}.`,
        });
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
          const out = await tool.handler(args, { principal, request });
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: !out.isError });
          return result(id, out);
        } catch (err) {
          gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: false });
          return result(id, {
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          });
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
        return result(id, await resource.read());
      }
      case 'prompts/list':
        return result(id, {
          prompts: prompts.map(({ get, ...prompt }) => prompt),
        });
      case 'prompts/get': {
        const name = body.params?.name;
        const prompt = prompts.find((p) => p.name === name);
        if (!prompt) return error(id, -32602, `Unknown prompt: ${String(name)}`);
        return result(id, await prompt.get(body.params?.arguments ?? {}));
      }
      default:
        return error(id, -32601, `Method not found: ${body.method}`);
    }
  }

  // Streamable HTTP transport: POST carries every client message.
  gateway.route('POST', '/mcp', async (req: Request) => {
    const auth = gateway.requireAuth(req);
    if ('response' in auth) return auth.response;
    let body: any;
    try {
      body = await req.json();
    } catch {
      return error(null, -32700, 'Parse error');
    }
    if (Array.isArray(body)) {
      const responses = await Promise.all(body.map((item) => dispatch(item, auth.principal, req)));
      const payloads = [];
      for (const res of responses) {
        if (res.status !== 202) payloads.push(await res.json());
      }
      return json(payloads);
    }
    return dispatch(body, auth.principal, req);
  });

  // No server-initiated SSE stream (capability not offered): GET is rejected.
  gateway.route('GET', '/mcp', () => new Response('Method Not Allowed: this server does not offer an SSE stream', { status: 405 }));
}
