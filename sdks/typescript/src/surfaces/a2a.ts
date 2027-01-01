import type { AgentGateway } from '../gateway.ts';
import { isRecord, objectValue, type JsonObject } from '../json-object.ts';
import { prefersMediaType } from '../accept.ts';
import { hasScopes } from '../middleware.ts';
import { json, type Principal } from '../types.ts';
import { requestFromV1, sendResultToV1, streamEventToV1, taskToV1 } from './a2a-v1.ts';
import { ActiveCall, streamResult } from './a2a-stream.ts';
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
  /**
   * Atomic replacement for shared stores, with undefined meaning insert if
   * absent. Custom get/set-only stores are serialized within one gateway.
   */
  compareAndSet?(id: string, expected: A2ATask | undefined, next: A2ATask): boolean | Promise<boolean>;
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
  compareAndSet(id: string, expected: A2ATask | undefined, next: A2ATask): boolean {
    if (this.tasks.get(id) !== expected || id !== next.id) return false;
    this.set(next);
    return true;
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
 * instance sees the same task and its owner. Requires atomic add and
 * compareAndSet operations to preserve writes across workers.
 */
export function createStateTaskStore(store: import('../state.ts').StateStore, options: { ttlSeconds?: number } = {}): A2ATaskStore {
  if (typeof store.add !== 'function' || typeof store.compareAndSet !== 'function') {
    throw new TypeError('A shared A2A task store requires atomic add and compareAndSet.');
  }
  const key = (id: string) => `a2a:task:${id}`;
  return {
    get: (id) => store.get<A2ATask>(key(id)),
    set: async (task) => {
      await store.set(key(task.id), task, options.ttlSeconds);
    },
    compareAndSet: (id, expected, next) => {
      if (id !== next.id) return false;
      return expected === undefined ? store.add!(key(id), next, options.ttlSeconds)
        : store.compareAndSet!(key(id), expected, next, options.ttlSeconds);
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
  /** Scopes for A2A messages, task reads and cancellations. Default: none. */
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
  /** True for message/stream or SendStreamingMessage. Set for both forms of onMessage. */
  streaming?: boolean;
  /** Media types requested for message response parts, independent of JSON-RPC or SSE framing. */
  acceptedOutputModes?: readonly string[];
  /**
   * Aborted by tasks/cancel. Disconnect also aborts work without a task.
   * Once a task is accepted, a dropped reader does not cancel it.
   */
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
      apiKey: { apiKeySecurityScheme: { name: 'X-API-Key', location: 'header' } },
      bearer: { httpAuthSecurityScheme: { scheme: 'bearer' } },
    };
    card.securityRequirements = [{ schemes: { apiKey: { list: [] } } }, { schemes: { bearer: { list: [] } } }];
  } else if (advertisesPublicAccess(gateway)) {
    card.securitySchemes = {};
    card.securityRequirements = [];
  }
  return card;
}

/** True when the request asks for the A2A 1.x line via the A2A-Version header. */
export function wantsA2AV1(req: Request): boolean {
  return majorVersion(req) === '1';
}

function majorVersion(req: Request): string {
  return req.headers.get('a2a-version')?.trim().split('.', 1)[0] ?? '0';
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
const V1_RESULT_CONVERTERS: Record<string, (value: unknown) => unknown> = {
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
  unsupportedVersion: -32009,
} as const;

/** @internal A composite task handler can defer to the native store. */
export const A2A_TASK_FALLTHROUGH = Symbol('use built-in A2A task handling');

const delegatedLookups = new WeakSet<NonNullable<A2AHandlers['onGetTask']>>();

/** @internal Reserved handles cannot fall through to an ordinary local store. */
export function delegatedTaskLookup(handler: NonNullable<A2AHandlers['onGetTask']>) {
  delegatedLookups.add(handler);
  return handler;
}

/** @internal Only fixed, client-safe RPC messages belong here. */
export class A2ARequestError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type Metadata = { owner?: string; tenant?: string; [key: string]: unknown };

function metadata(task?: A2ATask): Metadata {
  return task?.metadata && typeof task.metadata === 'object' ? task.metadata as Metadata : {};
}

function missing(): never {
  throw new A2ARequestError(RPC.taskNotFound, 'Task not found');
}

function terminal(task: A2ATask): boolean {
  return TERMINAL_STATES.has(task.status?.state);
}

function withHistory(task: A2ATask, limit?: unknown) {
  return typeof limit === 'number' && Number.isInteger(limit) && Array.isArray(task.history)
    ? { ...task, history: limit > 0 ? task.history.slice(-limit) : undefined } : task;
}

type Artifact = { artifactId?: string; parts?: unknown[] };

function applyArtifact(task: A2ATask, incoming: Artifact, append: boolean): A2ATask {
  const artifacts = [...(task.artifacts ?? [])];
  const item = structuredClone(incoming);
  const index = item.artifactId ? artifacts.findIndex(a => (a as Artifact)?.artifactId === item.artifactId) : -1;
  if (index === -1) artifacts.push(item);
  else if (!append) artifacts[index] = item;
  else {
    const old = artifacts[index] as Artifact;
    artifacts[index] = { ...old, ...item, parts: [...(old.parts ?? []), ...(item.parts ?? [])] };
  }
  return { ...task, artifacts };
}

export function mountA2A(gateway: AgentGateway, handlers: A2AHandlers = {}): void {
  const store = handlers.store ?? new MemoryTaskStore();
  const inflight = new Map<string, Set<ActiveCall>>();
  const delegated = handlers.onGetTask && delegatedLookups.has(handlers.onGetTask);
  const writes = new Map<string, Promise<void>>();

  // Coordinate local cancellation and handler registration on this id
  // without blocking an unrelated task's storage calls.
  async function editing<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = writes.get(id);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    writes.set(id, pending);
    try {
      if (previous) await previous;
      return await work();
    } finally {
      release();
      if (writes.get(id) === pending) writes.delete(id);
    }
  }

  // A failed CAS may mean the owner or terminal state changed. Repeat the
  // complete validation and projection on each fresh snapshot.
  async function update(id: string, change: (prev?: A2ATask) => A2ATask | undefined) {
    for (let attempt = 0; attempt < 128; ++attempt) {
      const previous = await store.get(id);
      const next = change(previous);
      if (!next) return { task: previous, changed: false };
      if (store.compareAndSet) {
        if (!await store.compareAndSet(id, previous, next)) continue;
      } else {
        await store.set(next);
      }
      return { task: next, changed: true };
    }
    throw new Error('Concurrent A2A task updates did not settle.');
  }

  // Only a stable principal id and tenant can establish ownership. Anonymous
  // tasks continue to use their server-issued opaque id as the capability.
  function ownsTask(task: A2ATask, principal: Principal): boolean {
    const meta = metadata(task);
    if (meta.tenant !== principal.tenant) return false;
    const owner = handlers.taskOwner ? handlers.taskOwner(task) : meta.owner;
    if (principal.anonymous) return owner === undefined || owner === 'anon' || owner === 'anonymous' ||
      typeof owner === 'string' && owner.startsWith('anon:');
    return owner === principal.id;
  }

  /** Return a previously committed terminal snapshot instead of forwarding a stale event. */
  async function persist(event: unknown, active: ActiveCall): Promise<A2ATask | undefined> {
    if (!event || typeof event !== 'object') return;
    const v = event as { kind?: string; id?: string; taskId?: string; status?: A2ATask['status'];
      artifact?: Artifact; append?: boolean };
    if (v.kind !== 'task' && v.kind !== 'status-update' && v.kind !== 'artifact-update') return;
    const id = v.kind === 'task' ? v.id : v.taskId;
    if (typeof id !== 'string' || !id) return;
    const { principal } = active;
    if (v.kind === 'task' && !active.bind(id)) missing();
    return editing(id, async () => {
      const result = await update(id, existing => {
        if (existing && !ownsTask(existing, principal)) missing();
        if (existing && terminal(existing)) return;
        if (v.kind === 'task') {
          const task = structuredClone(event as A2ATask);
          const prior = metadata(existing);
          const meta = { ...prior, ...metadata(task), owner: prior.owner ?? principal.id };
          if (principal.tenant === undefined) delete meta.tenant;
          else meta.tenant = principal.tenant;
          return { ...task, metadata: meta };
        }
        if (!existing) return;
        if (!active.bind(id)) missing();
        if (v.kind === 'status-update' && v.status) return { ...existing, status: structuredClone(v.status) };
        if (v.kind === 'artifact-update' && v.artifact) return applyArtifact(existing, v.artifact, v.append === true);
      });
      return !result.changed && result.task && terminal(result.task) ? result.task : undefined;
    });
  }

  async function lookup(id: string, ctx: A2ARequestContext, cancel = false): Promise<A2ATask> {
    const { principal } = ctx;
    const reserved = id.startsWith('agf-task-');
    if (reserved && !delegated) missing();
    const saved = await store.get(id);
    const cannotCancel = () => new A2ARequestError(RPC.taskNotCancelable, 'Task cannot be canceled');
    if (saved && !ownsTask(saved, principal)) missing();
    // A cached terminal state is immutable, but delegated access can change.
    // Recheck read access before returning it. Never invoke a cancellation
    // handler for an already terminal task.
    const finished = saved && terminal(saved);
    const custom = cancel && !finished ? handlers.onCancelTask : handlers.onGetTask;
    let remote: A2ATask | undefined;
    if (custom) {
      const found = await custom(id, ctx);
      if (reserved && found === A2A_TASK_FALLTHROUGH) missing();
      if (found !== A2A_TASK_FALLTHROUGH) {
        const task = found as A2ATask;
        if (!task || task.id !== id) missing();
        const meta = metadata(task);
        const bound = saved && meta.owner === undefined && meta.tenant === undefined && !handlers.taskOwner;
        if (!bound && !ownsTask(task, principal)) missing();
        if (finished) {
          if (cancel) throw cannotCancel();
          return saved;
        }
        if (!cancel || task.status?.state !== 'canceled') return task;
        remote = task;
      }
    }
    if (!cancel) return saved ?? missing();
    if (finished) throw cannotCancel();
    const { task } = await update(id, current => {
      if (!current) return remote && ownsTask(remote, principal) ? structuredClone(remote) : missing();
      if (!ownsTask(current, principal)) missing();
      if (terminal(current)) throw cannotCancel();
      const status = remote ? structuredClone(remote.status)
        : { ...current.status, state: 'canceled' as const, timestamp: new Date().toISOString() };
      return { ...current, status };
    });
    if (!task) missing();
    // Never signal a cancellation which failed to reach durable storage.
    for (const active of inflight.get(id) ?? []) {
      if (ownsTask(task, active.principal)) active.cancel(task);
    }
    return task;
  }

  function publicError(err: unknown) {
    if (err instanceof A2ARequestError) return { code: err.code, message: err.message };
    console.error('[agentgate] a2a threw:', err);
    return { code: RPC.internalError, message: gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error' };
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
    let body: JsonObject | undefined;
    try {
      body = objectValue(await req.json());
    } catch {
      return rpcError(null, RPC.parseError, 'Parse error: body is not valid JSON');
    }
    if (typeof body?.id === 'number' && !Number.isSafeInteger(body.id)) {
      return rpcError(null, RPC.invalidRequest, 'Numeric request ids must be safe integers');
    }
    const id = body && (typeof body.id === 'string' || typeof body.id === 'number') ? body.id : null;
    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return rpcError(id, RPC.invalidRequest, 'Invalid Request: expected a JSON-RPC 2.0 object with a method');
    }
    // A2A-Version negotiates the wire format. 1.x messages are translated into
    // the native 0.3 shapes, handled by the same code, and translated back out;
    // 0.3 and no header stay exactly as they were.
    const major = majorVersion(req);
    if (major !== '0' && major !== '1') return rpcError(id, RPC.unsupportedVersion, 'Unsupported A2A version');
    const v1 = major === '1';
    const fields = { method: body.method, params: objectValue(body.params) ?? {} };
    const request = v1 ? requestFromV1(fields) : fields;
    const convert = v1 ? V1_RESULT_CONVERTERS[request.method] : undefined;
    const reply = (result: unknown) => rpcResult(id, convert ? convert(result) : result);
    if (request.method === A2A_METHODS.getTask || request.method === A2A_METHODS.cancelTask) {
      if (!hasScopes(auth.principal, handlers.scopes)) return rpcError(id, RPC.taskNotFound, 'Task not found');
    }
    const ctx: A2ARequestContext = { requestId: id, gateway, principal: auth.principal, signal: req.signal };
    const { params } = request;
    try {
      switch (request.method) {
        case A2A_METHODS.sendMessage:
        case A2A_METHODS.streamMessage: {
          const message = params.message;
          const taskId = objectValue(message)?.taskId;
          if (typeof taskId === 'string' && taskId.startsWith('agf-task-') && !delegated) missing();
          if (!handlers.onMessage) return rpcError(id, RPC.unsupportedOperation, `Method not supported: ${body.method}`);
          if (!hasScopes(auth.principal, handlers.scopes)) return rpcError(id, RPC.invalidRequest, `Insufficient scope for ${request.method}`);
          if (!Array.isArray(objectValue(message)?.parts)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: message.parts is required');
          }
          const { configuration } = params;
          if (configuration !== undefined && !isRecord(configuration)) {
            return rpcError(id, RPC.invalidParams, 'Invalid params: configuration must be an object');
          }
          const modes = configuration?.acceptedOutputModes;
          if (modes !== undefined) {
            if (!Array.isArray(modes) || modes.some(mode => typeof mode !== 'string' || !mode.trim())) {
              return rpcError(id, RPC.invalidParams, 'Invalid params: configuration.acceptedOutputModes must be an array of non-empty strings');
            }
            ctx.acceptedOutputModes = modes;
          }
          const active = new ActiveCall(req, auth.principal, inflight);
          ctx.streaming = request.method === A2A_METHODS.streamMessage;
          ctx.signal = active.controller.signal;
          let streaming = false;
          try {
            if (taskId != null) {
              if (typeof taskId !== 'string' || !taskId) missing();
              await editing(taskId, async () => {
                // A delegated task can exist on another worker only. Validate
                // it through the very same owner-checked lookup as tasks/get.
                const task = await lookup(taskId, ctx);
                if (terminal(task)) throw new A2ARequestError(RPC.unsupportedOperation, 'Task is already terminal');
                if (!active.bind(taskId)) missing();
              });
            }
            if (ctx.signal.aborted && !active.canceled) return rpcError(id, RPC.unsupportedOperation, 'Request disconnected');
            // Legacy handlers accept custom roles and parts. Only the parts array is
            // required by this adapter, so leave application fields untouched.
            const result = active.canceled ?? await active.wait(
              Promise.resolve(handlers.onMessage(message as A2AMessage, ctx)),
            );
            const present = (value: unknown) => {
              const item = (value as A2ATask)?.kind === 'task'
                ? withHistory(value as A2ATask, configuration?.historyLength) : value;
              return convert ? convert(item) : item;
            };
            if (request.method === A2A_METHODS.streamMessage) {
              gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
              const response = streamResult(id, result, active, event => persist(event, active), present, publicError);
              streaming = true;
              return response;
            }
            const latest = active.canceled ?? await persist(result, active);
            gateway.emit({ type: 'a2a_message', agent: auth.principal.name, ok: true });
            return rpcResult(id, present(latest ?? result));
          } finally {
            if (!streaming) active.close();
          }
        }
        case A2A_METHODS.getTask:
        case A2A_METHODS.cancelTask: {
          if (typeof params.id !== 'string' || !params.id) return rpcError(id, RPC.invalidParams, 'Invalid params: id is required');
          const taskId = params.id;
          const task = request.method === A2A_METHODS.cancelTask
            ? await editing(taskId, () => lookup(taskId, ctx, true))
            : withHistory(await lookup(taskId, ctx), params.historyLength);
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
