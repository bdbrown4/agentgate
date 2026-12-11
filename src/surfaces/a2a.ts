import type { AgentGateway } from '../gateway.ts';
import { hasScopes } from '../middleware.ts';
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
  securitySchemes?: Record<string, unknown>;
  security?: Record<string, string[]>[];
}

export type TaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'rejected'
  | 'auth-required'
  | 'unknown';

export interface A2ATask {
  kind: 'task';
  id: string;
  contextId?: string;
  status: { state: TaskState; timestamp: string; message?: unknown };
  artifacts?: unknown[];
  history?: unknown[];
  [key: string]: unknown;
}

/** Where tasks live between calls. Return a promise for a database-backed store. */
export interface A2ATaskStore {
  get(id: string): A2ATask | undefined | Promise<A2ATask | undefined>;
  set(task: A2ATask): void | Promise<void>;
}

/** Default store: tasks live as long as the gateway process. */
export class MemoryTaskStore implements A2ATaskStore {
  private tasks = new Map<string, A2ATask>();
  private readonly max: number;
  /** Bounded like everything else that lives in process memory. */
  constructor(max = 1000) {
    this.max = max;
  }
  get(id: string): A2ATask | undefined {
    return this.tasks.get(id);
  }
  set(task: A2ATask): void {
    this.tasks.delete(task.id);
    this.tasks.set(task.id, task);
    for (const id of this.tasks.keys()) {
      if (this.tasks.size <= this.max) break;
      this.tasks.delete(id);
    }
  }
}

const TERMINAL_STATES = new Set<TaskState>(['completed', 'canceled', 'failed', 'rejected']);

export interface A2AHandlers {
  /** Handle a message/send or message/stream JSON-RPC call. Return the result object, or an async iterable of events for streaming. */
  onMessage?: (message: A2AMessage, ctx: A2ARequestContext) => Promise<unknown> | unknown;
  /** Handle tasks/get. Default: the task store. */
  onGetTask?: (taskId: string, ctx: A2ARequestContext) => Promise<unknown> | unknown;
  /** Handle tasks/cancel. Default: cancel in the task store. */
  onCancelTask?: (taskId: string, ctx: A2ARequestContext) => Promise<unknown> | unknown;
  /** Task persistence. Default: in-memory. */
  store?: A2ATaskStore;
  /** Scopes a caller needs for message/send and message/stream. Default: none. */
  scopes?: string[];
  /** Who owns a task: callers can only read or cancel their own. Default: the principal that created it. */
  taskOwner?: (task: A2ATask) => string | undefined;
}

/** A message/send payload: the text lives in parts, the conversation in contextId. */
export interface A2AMessage {
  role: string;
  parts: { kind: string; text?: string; [key: string]: unknown }[];
  messageId?: string;
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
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
    capabilities: { streaming: true, pushNotifications: false },
    skills,
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    ...(gateway.options.auth?.keys?.length
      ? {
          // So A2A clients can discover how to authenticate.
          securitySchemes: {
            apiKey: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'Bearer <api key>' },
            bearer: { type: 'http', scheme: 'bearer' },
          },
          security: [{ apiKey: [] }, { bearer: [] }],
        }
      : {}),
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
  // A2A-specific errors
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  unsupportedOperation: -32004,
} as const;

export function mountA2A(gateway: AgentGateway, handlers: A2AHandlers = {}, skills: AgentSkill[] = []): void {
  const card = buildAgentCard(gateway, skills);
  const store = handlers.store ?? new MemoryTaskStore();

  /** Keep the task store in step with what the handler returns or streams. */
  async function persist(event: unknown, owner: string): Promise<void> {
    if (!event || typeof event !== 'object') return;
    const value = event as { kind?: string; id?: string; taskId?: string; status?: A2ATask['status'] };
    if (value.kind === 'task' && typeof value.id === 'string') {
      const task = value as A2ATask;
      // A handler that continues an existing task must not re-stamp its owner.
      const existing = await store.get(task.id);
      const keptOwner = (existing?.metadata as { owner?: string } | undefined)?.owner ?? owner;
      await store.set({ ...task, metadata: { ...(existing?.metadata as object | undefined), ...(task.metadata as object | undefined), owner: keptOwner } });
    } else if (value.kind === 'status-update' && typeof value.taskId === 'string' && value.status) {
      const existing = await store.get(value.taskId);
      if (existing) await store.set({ ...existing, status: value.status });
    } else if (value.kind === 'artifact-update' && typeof value.taskId === 'string' && (value as { artifact?: unknown }).artifact) {
      const existing = await store.get(value.taskId);
      if (existing) await store.set({ ...existing, artifacts: [...(existing.artifacts ?? []), (value as { artifact: unknown }).artifact] });
    }
  }

  function ownsTask(task: A2ATask, principal: string): boolean {
    const owner = handlers.taskOwner ? handlers.taskOwner(task) : (task.metadata as { owner?: string } | undefined)?.owner;
    return owner === undefined || owner === principal;
  }

  /** SSE response: one JSON-RPC event per handler yield, or a single event. */
  function streamResult(id: string | number | null, result: unknown, owner: string): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (payload: unknown) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            /* client went away */
          }
        };
        try {
          const isIterable = typeof result === 'object' && result !== null && Symbol.asyncIterator in result;
          if (isIterable) {
            for await (const event of result as AsyncIterable<unknown>) {
              await persist(event, owner);
              write({ jsonrpc: '2.0', id, result: event });
            }
          } else {
            await persist(result, owner);
            write({ jsonrpc: '2.0', id, result });
          }
        } catch (err) {
          write({ jsonrpc: '2.0', id, error: { code: RPC.internalError, message: err instanceof Error ? err.message : String(err) } });
        } finally {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  }

  gateway.route('GET', gateway.path('/.well-known/agent-card.json'), () => json(card));
  gateway.route('GET', gateway.path('/.well-known/agent.json'), () => json(card)); // legacy path

  gateway.route('POST', gateway.path('/a2a'), async (req: Request) => {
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
        case A2A_METHODS.sendMessage: {
          if (!handlers.onMessage) return rpcError(id, RPC.unsupportedOperation, `Method not supported: ${body.method}`);
          if (!hasScopes(auth.principal, handlers.scopes)) return rpcError(id, RPC.invalidRequest, 'Insufficient scope for message/send');
          if (!params.message || !Array.isArray(params.message.parts)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: message.parts is required');
          }
          // Continuing a task by naming its taskId must not hand it over.
          if (typeof params.message.taskId === 'string') {
            const existing = await store.get(params.message.taskId);
            if (existing && !ownsTask(existing, auth.principal.name)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.message.taskId}`);
          }
          const result = await handlers.onMessage(params.message, ctx);
          await persist(result, auth.principal.name);
          gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
          return rpcResult(id, result);
        }
        case A2A_METHODS.streamMessage: {
          if (!handlers.onMessage) return rpcError(id, RPC.unsupportedOperation, `Method not supported: ${body.method}`);
          if (!hasScopes(auth.principal, handlers.scopes)) return rpcError(id, RPC.invalidRequest, 'Insufficient scope for message/stream');
          if (!params.message || !Array.isArray(params.message.parts)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: message.parts is required');
          }
          if (typeof params.message.taskId === 'string') {
            const existing = await store.get(params.message.taskId);
            if (existing && !ownsTask(existing, auth.principal.name)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.message.taskId}`);
          }
          const result = await handlers.onMessage(params.message, ctx);
          gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
          return streamResult(id, result, auth.principal.name);
        }
        case A2A_METHODS.getTask: {
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          if (handlers.onGetTask) {
            const found = await handlers.onGetTask(params.id, ctx);
            // Custom stores get the same ownership gate as the built-in one.
            if (found && typeof found === 'object' && !ownsTask(found as A2ATask, auth.principal.name)) {
              return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
            }
            return rpcResult(id, found);
          }
          const task = await store.get(params.id);
          if (!task || !ownsTask(task, auth.principal.name)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          const historyLength = typeof params.historyLength === 'number' ? params.historyLength : undefined;
          if (historyLength !== undefined && Array.isArray(task.history)) {
            return rpcResult(id, { ...task, history: historyLength > 0 ? task.history.slice(-historyLength) : undefined });
          }
          return rpcResult(id, task);
        }
        case A2A_METHODS.cancelTask: {
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          if (handlers.onCancelTask) {
            const found = await handlers.onCancelTask(params.id, ctx);
            if (found && typeof found === 'object' && !ownsTask(found as A2ATask, auth.principal.name)) {
              return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
            }
            return rpcResult(id, found);
          }
          const task = await store.get(params.id);
          if (!task || !ownsTask(task, auth.principal.name)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          if (TERMINAL_STATES.has(task.status.state)) {
            return rpcError(id, RPC.taskNotCancelable, `Task cannot be canceled (state: ${task.status.state})`);
          }
          task.status = { ...task.status, state: 'canceled', timestamp: new Date().toISOString() };
          await store.set(task);
          return rpcResult(id, task);
        }
        default:
          return rpcError(id, RPC.methodNotFound, `Method not found: ${body.method}`);
      }
    } catch (err) {
      console.error('[agentgate] a2a threw:', err);
      const message = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error';
      return rpcError(id, RPC.internalError, message);
    }
  });
}
