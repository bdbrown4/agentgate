import type { AgentGateway } from '../gateway.ts';
import { json } from '../types.ts';

// ── Minimal A2A shapes (https://a2a-protocol.org) ─────────────────────

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
}

export interface AgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  capabilities: { streaming: boolean; pushNotifications: boolean };
  skills: AgentSkill[];
  defaultInputModes: string[];
  defaultOutputModes: string[];
}

export interface A2AHandlers {
  /** Handle a message/send or message/stream JSON-RPC call. Return the result object. */
  onMessage?: (message: { role: string; parts: { kind: string; text?: string }[] }, ctx: A2ARequestContext) => Promise<unknown> | unknown;
  /** Handle tasks/get. */
  onGetTask?: (taskId: string) => Promise<unknown> | unknown;
  /** Handle tasks/cancel. */
  onCancelTask?: (taskId: string) => Promise<unknown> | unknown;
}

export interface A2ARequestContext {
  requestId: string | number | null;
  gateway: AgentGateway;
  principal: import('../types.ts').Principal;
}

const PROTOCOL_VERSION = '0.2.5';

export function buildAgentCard(gateway: AgentGateway, skills: AgentSkill[] = []): AgentCard {
  const site = gateway.options.site;
  return {
    name: site.name,
    description: site.description ?? `${site.name} agent endpoint.`,
    url: gateway.absolutePath('/a2a'),
    version: '1.0.0',
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { streaming: false, pushNotifications: false },
    skills,
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
  };
}

// ── JSON-RPC helpers ──────────────────────────────────────────────────

export const A2A_METHODS = {
  sendMessage: 'message/send',
  streamMessage: 'message/stream',
  getTask: 'tasks/get',
  cancelTask: 'tasks/cancel',
} as const;

export function rpcResult(id: string | number | null, result: unknown): Response {
  return json({ jsonrpc: '2.0', id, result });
}

export function rpcError(id: string | number | null, code: number, message: string): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } });
}

export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

export function mountA2A(gateway: AgentGateway, handlers: A2AHandlers = {}, skills: AgentSkill[] = []): void {
  const card = buildAgentCard(gateway, skills);

  gateway.route('GET', '/.well-known/agent-card.json', () => json(card));
  gateway.route('GET', '/.well-known/agent.json', () => json(card)); // legacy path

  gateway.route('POST', '/a2a', async (req: Request) => {
    const auth = gateway.requireAuth(req);
    if ('response' in auth) return auth.response;
    let body: any;
    try {
      body = await req.json();
    } catch {
      return rpcError(null, RPC.parseError, 'Parse error: body is not valid JSON');
    }
    const id = body && (typeof body.id === 'string' || typeof body.id === 'number') ? body.id : null;
    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return rpcError(id, RPC.invalidRequest, 'Invalid Request: expected a JSON-RPC 2.0 object with a method');
    }
    const ctx: A2ARequestContext = { requestId: id, gateway, principal: auth.principal };
    const params = body.params ?? {};
    try {
      switch (body.method) {
        case A2A_METHODS.sendMessage:
        case A2A_METHODS.streamMessage: {
          if (!handlers.onMessage) return rpcError(id, RPC.methodNotFound, `Method not supported: ${body.method}`);
          if (!params.message || !Array.isArray(params.message.parts)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: message.parts is required');
          }
          const result = await handlers.onMessage(params.message, ctx);
          gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
          return rpcResult(id, result);
        }
        case A2A_METHODS.getTask: {
          if (!handlers.onGetTask) return rpcError(id, RPC.methodNotFound, 'Method not supported: tasks/get');
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          return rpcResult(id, await handlers.onGetTask(params.id));
        }
        case A2A_METHODS.cancelTask: {
          if (!handlers.onCancelTask) return rpcError(id, RPC.methodNotFound, 'Method not supported: tasks/cancel');
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          return rpcResult(id, await handlers.onCancelTask(params.id));
        }
        default:
          return rpcError(id, RPC.methodNotFound, `Method not found: ${body.method}`);
      }
    } catch (err) {
      return rpcError(id, RPC.internalError, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
