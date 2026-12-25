import type { AgentGateway } from '../gateway.ts';
import { prefersMediaType } from '../accept.ts';
import { hasScopes } from '../middleware.ts';
import { json } from '../types.ts';
import { requestFromV1, sendResultToV1, streamEventToV1, taskToV1 } from './a2a-v1.ts';
import { A2A_AGENT_CARD_TYPE } from './media-types.ts';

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
  provider?: { organization: string; url: string };
  documentationUrl?: string;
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

/**
 * Task store on a shared StateStore: tasks survive a restart and every
 * instance sees the same task and its owner.
 */
export function createStateTaskStore(store: import('../state.ts').StateStore, options: { ttlSeconds?: number } = {}): A2ATaskStore {
  const key = (id: string) => `a2a:task:${id}`;
  return {
    get: (id) => store.get<A2ATask>(key(id)),
    set: async (task) => {
      await store.set(key(task.id), task, options.ttlSeconds);
    },
  };
}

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
  /** Media types requested for message response parts, independent of JSON-RPC or SSE framing. */
  acceptedOutputModes?: readonly string[];
  /** Aborted when the task is cancelled (tasks/cancel) or the stream disconnects. */
  signal: AbortSignal;
}

const PROTOCOL_VERSION = '0.3.0';
const A2A_ALLOW = 'POST, OPTIONS';
const CARD_PATH = '/.well-known/agent-card.json';
const LEGACY_CARD_PATH = '/.well-known/agent.json';

/** The RPC endpoint accepts POST. Its two discovery documents are read-only. */
export function a2aPreflight(gateway: AgentGateway, path: string) {
  if (!gateway.options.surfaces.a2a) return;
  const common = 'accept, content-type, authorization, x-api-key';
  if (path === gateway.path('/a2a')) {
    return { allow: A2A_ALLOW, allowHeaders: common + ', a2a-version' };
  }
  const primary = path === gateway.path(CARD_PATH);
  if (primary || path === gateway.path(LEGACY_CARD_PATH)) {
    return { allow: 'GET, HEAD, OPTIONS', allowHeaders: primary ? common + ', a2a-version' : common };
  }
}

function cardDetails(gateway: AgentGateway) {
  const { provider, documentationUrl } = gateway.options.a2a ?? {};
  return {
    ...(provider && { provider: { organization: provider.organization, url: provider.url } }),
    ...(documentationUrl && { documentationUrl }),
  };
}

// This marker describes access. A host adding mandatory credentials or scopes
// later must not accidentally continue advertising an open endpoint.
function advertisesPublicAccess(gateway: AgentGateway): boolean {
  const { auth, a2a } = gateway.options;
  return a2a?.public === true && !auth?.required && !a2a.scopes?.length;
}

/** A2A 1.0 card: `supportedInterfaces` replaces `url` + `protocolVersion`. */
export function buildAgentCardV1(gateway: AgentGateway, skills: AgentSkill[] = []): Record<string, unknown> {
  const site = gateway.options.site;
  const url = gateway.absolutePath('/a2a');
  const card: Record<string, unknown> = {
    name: site.name,
    description: site.description ?? `${site.name} agent endpoint.`,
    ...cardDetails(gateway),
    // 1.0 first, the 0.3 line second: both are served at the same URL.
    supportedInterfaces: [
      { url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url, protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
    ],
    version: '1.0.0',
    capabilities: { streaming: true, pushNotifications: false },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: skills.map((skill) => ({
      id: skill.id,
      name: skill.name ?? skill.id,
      description: skill.description ?? '',
      tags: skill.tags ?? [],
      examples: skill.examples ?? [],
      inputModes: [],
      outputModes: [],
      securityRequirements: [],
    })),
  };
  if (gateway.options.auth?.keys?.length) {
    card.securitySchemes = {
      apiKey: { type: 'apiKey', name: 'X-API-Key', in: 'header' },
      bearer: { type: 'http', scheme: 'bearer' },
    };
    card.securityRequirements = [{ apiKey: [] }, { bearer: [] }];
  } else if (advertisesPublicAccess(gateway)) {
    card.securitySchemes = {};
    card.securityRequirements = [];
  }
  return card;
}

/** True when the request asks for the A2A 1.x line via the A2A-Version header. */
export function wantsA2AV1(req: Request): boolean {
  const requested = req.headers.get('a2a-version')?.trim();
  return Boolean(requested && /^\d+/.test(requested) && Number.parseInt(requested, 10) >= 1);
}

export function buildAgentCard(gateway: AgentGateway, skills: AgentSkill[] = []): AgentCard {
  const site = gateway.options.site;
  return {
    name: site.name,
    description: site.description ?? `${site.name} agent endpoint.`,
    url: gateway.absolutePath('/a2a'),
    ...cardDetails(gateway),
    version: '1.0.0',
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { streaming: true, pushNotifications: false },
    // The 0.3 schema and strict clients require an array even when a host
    // omitted this optional SDK field. Do not modify the registry entries.
    skills: skills.map((skill) => ({ ...skill, tags: skill.tags ?? [] })),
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
      : advertisesPublicAccess(gateway) ? { securitySchemes: {}, security: [] } : {}),
  };
}

// ── JSON-RPC helpers ──────────────────────────────────────────────────

export const A2A_METHODS = {
  sendMessage: 'message/send',
  streamMessage: 'message/stream',
  getTask: 'tasks/get',
  cancelTask: 'tasks/cancel',
} as const;

/** How a 0.3 result becomes the 1.0 payload for each method. */
const V1_RESULT_CONVERTERS: Record<string, (value: any) => unknown> = {
  [A2A_METHODS.sendMessage]: sendResultToV1,
  [A2A_METHODS.streamMessage]: streamEventToV1,
  [A2A_METHODS.getTask]: taskToV1,
  [A2A_METHODS.cancelTask]: taskToV1,
};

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

/** @internal A composite task handler can defer to the native store. */
export const A2A_TASK_FALLTHROUGH = Symbol('use built-in A2A task handling');

/** @internal Only fixed, client-safe RPC messages belong here. */
export class A2ARequestError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export function mountA2A(gateway: AgentGateway, handlers: A2AHandlers = {}): void {
  const store = handlers.store ?? new MemoryTaskStore();
  /** In-flight handlers a tasks/cancel can reach. Key: task id. */
  const inflight = new Map<string, AbortController>();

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

  /**
   * A stored task belongs to its original principal ID. Hosts migrating
   * legacy records must resolve owners using a trusted account mapping.
   * A display name is never an identity.
   *
   * Anonymous callers have no verified identity to own anything with: the
   * server-issued, unguessable task id is the only capability they hold, and
   * a shared 'anon' label must never confer ownership. They may therefore
   * continue anonymously-owned tasks (including records written by 2.0.1
   * under the old 'anon' label) but never a task owned by a keyed principal.
   */
  function ownsTask(task: A2ATask, principal: { id: string; anonymous?: boolean }): boolean {
    const owner = handlers.taskOwner ? handlers.taskOwner(task) : (task.metadata as { owner?: string } | undefined)?.owner;
    if (principal.anonymous) return owner === undefined || owner === 'anon' || owner === 'anonymous' || owner.startsWith('anon:');
    return owner === principal.id;
  }

  // A delegated result need not echo private ownership metadata back over
  // the wire. Look up the original local binding before calling a custom
  // handler, including a handler that cancels a task as a side effect.
  function allowedResult(found: A2ATask, saved: A2ATask | undefined, principal: { id: string; anonymous?: boolean }): boolean {
    if (!handlers.taskOwner && saved && (found.metadata as { owner?: string } | undefined)?.owner === undefined && found.id === saved.id)
      return ownsTask(saved, principal);
    return ownsTask(found, principal);
  }

  function publicError(err: unknown) {
    if (err instanceof A2ARequestError) return { code: err.code, message: err.message };
    console.error('[agentgate] a2a threw:', err);
    return { code: RPC.internalError, message: gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error' };
  }

  /** SSE response: one JSON-RPC event per handler yield, or a single event. */
  function streamResult(id: string | number | null, result: unknown, owner: string, controller?: AbortController, taskId?: string, convert: (event: unknown) => unknown = (event) => event): Response {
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
              write({ jsonrpc: '2.0', id, result: convert(event) });
            }
          } else {
            await persist(result, owner);
            write({ jsonrpc: '2.0', id, result: convert(result) });
          }
        } catch (err) {
          write({ jsonrpc: '2.0', id, error: publicError(err) });
        } finally {
          if (taskId) inflight.delete(taskId);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
      cancel() {
        controller?.abort('disconnect');
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  }

  // Built per request: skills registered after startup appear immediately.
  const card = () => buildAgentCard(gateway, gateway.registry.skills.list());
  // Default to the type in the AI Catalog. Strict JSON clients may request
  // application/json independently of the wire version they negotiate.
  gateway.document(gateway.path(CARD_PATH), (req) => {
    const asJson = prefersMediaType(req.headers.get('accept'), 'application/json', A2A_AGENT_CARD_TYPE, true);
    const body = wantsA2AV1(req) ? buildAgentCardV1(gateway, gateway.registry.skills.list()) : card();
    return json(body, 200, {
      'content-type': `${asJson ? 'application/json' : A2A_AGENT_CARD_TYPE}; charset=utf-8`,
      vary: 'Accept, A2A-Version',
    });
  });
  gateway.document(gateway.path(LEGACY_CARD_PATH), () => json(card()));

  for (const method of ['GET', 'HEAD']) {
    gateway.route(method, gateway.path('/a2a'), () =>
      json({ error: 'method_not_allowed', agentCard: gateway.absolutePath(CARD_PATH) }, 405, { allow: A2A_ALLOW }));
  }

  gateway.authRoute('POST', gateway.path('/a2a'), async (req, resolveAuth) => {
    const auth = await resolveAuth();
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
    // A2A-Version negotiates the wire format. 1.x messages are translated into
    // the native 0.3 shapes, handled by the same code, and translated back out;
    // 0.3 and no header stay exactly as they were.
    const v1 = wantsA2AV1(req);
    const request = v1 ? requestFromV1(body) : body;
    const convert = v1 ? V1_RESULT_CONVERTERS[request.method] : undefined;
    const reply = (result: unknown) => rpcResult(id, convert ? convert(result) : result);
    const controller = new AbortController();
    req.signal?.addEventListener('abort', () => controller.abort('disconnect'), { once: true });
    const ctx: A2ARequestContext = { requestId: id, gateway, principal: auth.principal, signal: controller.signal };
    const params = request.params ?? {};
    try {
      switch (request.method) {
        case A2A_METHODS.sendMessage:
        case A2A_METHODS.streamMessage: {
          if (!handlers.onMessage) return rpcError(id, RPC.unsupportedOperation, `Method not supported: ${body.method}`);
          if (!hasScopes(auth.principal, handlers.scopes)) return rpcError(id, RPC.invalidRequest, `Insufficient scope for ${request.method}`);
          if (!params.message || !Array.isArray(params.message.parts)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: message.parts is required');
          }
          const { configuration } = params;
          if (configuration !== undefined && (!configuration || typeof configuration !== 'object' || Array.isArray(configuration))) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: configuration must be an object');
          }
          const modes = configuration?.acceptedOutputModes;
          if (modes !== undefined) {
            if (!Array.isArray(modes) || modes.some(mode => typeof mode !== 'string' || !mode.trim())) {
              return rpcError(id, RPC.invalidParams, 'Invalid params: configuration.acceptedOutputModes must be an array of non-empty strings');
            }
            ctx.acceptedOutputModes = modes;
          }
          // Continuing a task by naming its taskId must not hand it over.
          if (typeof params.message.taskId === 'string') {
            const existing = await store.get(params.message.taskId);
            if (existing && !ownsTask(existing, auth.principal)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.message.taskId}`);
          }
          const taskId = typeof params.message.taskId === 'string' ? params.message.taskId : undefined;
          if (taskId) inflight.set(taskId, controller);
          let streaming = false;
          try {
            const result = await handlers.onMessage(params.message, ctx);
            if (request.method === A2A_METHODS.streamMessage) {
              gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
              const response = streamResult(id, result, auth.principal.id, controller, taskId, convert);
              streaming = true; // The stream now owns cleanup until the last event.
              return response;
            }
            await persist(result, auth.principal.id);
            gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
            return reply(result);
          } finally {
            if (taskId && !streaming) inflight.delete(taskId);
          }
        }
        case A2A_METHODS.getTask: {
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          const task = await store.get(params.id);
          if (task && !ownsTask(task, auth.principal)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          if (handlers.onGetTask) {
            const found = await handlers.onGetTask(params.id, ctx);
            if (found !== A2A_TASK_FALLTHROUGH) {
              // Custom stores get the same ownership gate as the built-in one.
              if (found && typeof found === 'object' && !allowedResult(found as A2ATask, task, auth.principal)) {
                return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
              }
              return reply(found);
            }
          }
          if (!task || !ownsTask(task, auth.principal)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          const historyLength = typeof params.historyLength === 'number' ? params.historyLength : undefined;
          if (historyLength !== undefined && Array.isArray(task.history)) {
            return reply({ ...task, history: historyLength > 0 ? task.history.slice(-historyLength) : undefined });
          }
          return reply(task);
        }
        case A2A_METHODS.cancelTask: {
          if (typeof params.id !== 'string') return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          const task = await store.get(params.id);
          if (task && !ownsTask(task, auth.principal)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          if (handlers.onCancelTask) {
            const found = await handlers.onCancelTask(params.id, ctx);
            if (found !== A2A_TASK_FALLTHROUGH) {
              if (found && typeof found === 'object' && !allowedResult(found as A2ATask, task, auth.principal)) {
                return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
              }
              inflight.get(params.id)?.abort('cancelled');
              return reply(found);
            }
          }
          if (!task || !ownsTask(task, auth.principal)) return rpcError(id, RPC.taskNotFound, `Task not found: ${params.id}`);
          if (TERMINAL_STATES.has(task.status.state)) {
            return rpcError(id, RPC.taskNotCancelable, `Task cannot be canceled (state: ${task.status.state})`);
          }
          inflight.get(params.id)?.abort('cancelled');
          task.status = { ...task.status, state: 'canceled', timestamp: new Date().toISOString() };
          await store.set(task);
          return reply(task);
        }
        default:
          return rpcError(id, RPC.methodNotFound, `Method not found: ${body.method}`);
      }
    } catch (err) {
      const error = publicError(err);
      return rpcError(id, error.code, error.message);
    }
  });
}
