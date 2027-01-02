import { isRecord, objectValue, type JsonObject } from '../json-object.ts';
import type { GatewayOptions } from '../types.ts';
import { hasScopes } from '../middleware.ts';
import { cleanMetadata } from '../metadata.ts';
import {
  A2ARequestError, A2A_TASK_FALLTHROUGH, RPC, delegatedTaskLookup,
  type A2AMessage, type A2ARequestContext, type AgentSkill,
} from '../surfaces/a2a.ts';
import { messageFromV1, messageToV1, partFromV1 } from '../surfaces/a2a-v1.ts';
import { getCard, rpc } from './http.ts';
import { discoveryFailed, observeContract, observeVersion } from './inventory.ts';
import type { FederatedA2A } from './types.ts';

type Context = A2ARequestContext;
type Route = { selector: string; source: FederatedA2A };
type Local = GatewayOptions['a2a'];
type Binding = {
  selector: string;
  endpoint: string;
  owner: string | null;
  tenant?: string;
  taskId?: string;
  contextId?: string;
  localContext?: string;
};

const field = 'agentgate.skill';
const taskPrefix = 'agf-task-';
const contextPrefix = 'agf-context-';
const ttl = 24 * 60 * 60;
const states = new Set(['submitted', 'working', 'completed', 'failed', 'canceled',
  'input-required', 'rejected', 'auth-required', 'unknown']);

function invalid(): never {
  throw new A2ARequestError(RPC.invalidParams, 'Invalid federated agent selection or message.');
}
function missing(): never {
  throw new A2ARequestError(RPC.taskNotFound, 'Task or context not found.');
}
function failed(): never {
  throw new A2ARequestError(RPC.internalError, 'The remote agent could not complete this request.');
}

async function discover(source: FederatedA2A) {
  const cardUrl = new URL(source.cardUrl ?? '/.well-known/agent-card.json', source.url).href;
  const card = await getCard(source, cardUrl, { 'a2a-version': source.version ?? '0.3' });
  if (!isRecord(card) || !Array.isArray(card.skills)) {
    throw new Error('A2A federation requires an agent card with skills.');
  }
  const skills: unknown[] = card.skills;
  const selected = source.skills.map(id => {
    const matches = skills.filter(skill => objectValue(skill)?.id === id);
    const item = objectValue(matches[0]);
    if (matches.length !== 1 || !item || typeof item.name !== 'string' || typeof item.description !== 'string') {
      throw new Error('A2A federation requires one matching skill on the agent card: ' + id);
    }
    const selector = source.namespace + '__' + id;
    const skill: AgentSkill = {
      id: selector,
      name: cleanMetadata(item.name, 256) || selector,
      description: 'Set message.metadata["agentgate.skill"] to ' + JSON.stringify(selector) + '. ' + cleanMetadata(item.description),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 32)
        .filter((tag: unknown) => typeof tag === 'string')
        .map((tag: string) => cleanMetadata(tag, 128)).filter(Boolean) : [],
    };
    return { skill, route: { selector, source } };
  });
  const advertised = Array.isArray(card.supportedInterfaces) && card.supportedInterfaces.find(
    (entry: unknown) => isRecord(entry) && entry.protocolBinding === 'JSONRPC' && entry.url === source.url &&
      entry.protocolVersion === (source.version ?? '0.3'));
  observeVersion(source, objectValue(advertised)?.protocolVersion ?? card.protocolVersion, card.version);
  observeContract(source, selected.map(({ skill }) => skill));
  return selected;
}

function key(ctx: Context, id: string) {
  return 'federation:a2a:' + ctx.gateway.absolutePath('/a2a') + ':' + id;
}

function sameEndpoint(stored: string, configured: string): boolean {
  // A pre-upgrade binding may lack a root slash or retain a default port.
  // Compare the complete canonical URLs, never just their origins.
  try {
    return new URL(stored).href === new URL(configured).href;
  } catch {
    return false;
  }
}

// Never send a caller-provided task or context ID to a service. Anonymous
// callers must possess the opaque local ID; keyed callers also need ownership.
async function resolve(ctx: Context, routes: Map<string, Route>, id: string) {
  const binding = await ctx.gateway.options.state.get<Binding>(key(ctx, id));
  const route = binding && routes.get(binding.selector);
  if (!route || !binding || !sameEndpoint(binding.endpoint, route.source.url) ||
      binding.owner !== (ctx.principal.anonymous ? null : ctx.principal.id) ||
      binding.tenant !== ctx.principal.tenant || !hasScopes(ctx.principal, route.source.scopes) ||
      !hasScopes(ctx.principal, ctx.gateway.options.a2a?.scopes)) missing();
  return { route, binding };
}

function validParts(parts: unknown): parts is unknown[] {
  return Array.isArray(parts) && parts.every((part: unknown) => typeof objectValue(part)?.kind === 'string');
}

function messageReply(value: unknown, taskId?: string, contextId?: string) {
  if (!isRecord(value) || !validParts(value.parts) || !value.parts.length ||
      (value.messageId != null && typeof value.messageId !== 'string') ||
      (value.role !== 'agent' && value.role !== 'user')) failed();
  return {
    kind: 'message', role: value.role, messageId: value.messageId ?? crypto.randomUUID(), parts: value.parts,
    ...(taskId && { taskId }), ...(contextId && { contextId }),
  };
}

type Delegation =
  | { action: 'send'; message: A2AMessage; binding?: Binding; localTask?: string }
  | { action: 'get' | 'cancel'; binding: Binding; localTask: string };

function remoteRequest(operation: Delegation, ctx: Context, modern: boolean) {
  if (operation.action === 'send') {
    return {
      method: modern ? 'SendMessage' : 'message/send',
      params: {
        message: modern ? messageToV1(operation.message) : operation.message,
        ...(ctx.acceptedOutputModes && { configuration: { acceptedOutputModes: ctx.acceptedOutputModes } }),
      },
    };
  }
  if (!operation.binding.taskId) missing();
  const methods = modern
    ? { get: 'GetTask', cancel: 'CancelTask' }
    : { get: 'tasks/get', cancel: 'tasks/cancel' };
  const method = methods[operation.action];
  return { method, params: { id: operation.binding.taskId } };
}

// Only 1.0 SendMessage has a wrapper. Task reads and cancellations return a task directly.
function unwrapReply(result: unknown, send: boolean, modern: boolean) {
  if (!isRecord(result)) failed();
  if (!send) return { raw: result, isMessage: false };
  if (!modern) return { raw: result, isMessage: result.kind === 'message' };
  if (result.message && result.task) failed();
  const raw = result.message || result.task;
  if (!isRecord(raw)) failed();
  return { raw, isMessage: !!result.message };
}

function artifactReply(artifact: unknown, modern: boolean) {
  if (!isRecord(artifact) || !Array.isArray(artifact.parts)) failed();
  for (const field of ['artifactId', 'name', 'description']) {
    if (artifact[field] != null && typeof artifact[field] !== 'string') failed();
  }
  const parts = modern ? artifact.parts.map(partFromV1) : artifact.parts;
  if (!validParts(parts)) failed();
  return {
    artifactId: artifact.artifactId, name: artifact.name, description: artifact.description,
    parts,
  };
}

// Reconstruct ownership from the verified local binding. A fresh replica does
// not have to trust or cache remote metadata.
function taskReply(raw: JsonObject, id: string, binding: Binding, modern: boolean) {
  const { owner, tenant, localContext: contextId } = binding;
  const toMessage = (value: unknown) => messageReply(modern ? messageFromV1(value) : value, id, contextId);
  const status = objectValue(raw.status);
  if ((!modern && raw.kind !== 'task') || typeof status?.state !== 'string') failed();
  const state = modern ? status.state.replace(/^TASK_STATE_/, '').toLowerCase().replaceAll('_', '-') : status.state;
  if (!states.has(state)) failed();
  if (raw.history != null && !Array.isArray(raw.history)) failed();
  if (raw.artifacts != null && !Array.isArray(raw.artifacts)) failed();
  return {
    kind: 'task', id, ...(contextId && { contextId }),
    ...((owner !== null || tenant !== undefined) && {
      metadata: {
        ...(owner !== null && { owner }),
        ...(tenant !== undefined && { tenant }),
      },
    }),
    status: {
      state,
      ...(status.timestamp ? { timestamp: status.timestamp } : {}),
      ...(status.message ? { message: toMessage(status.message) } : {}),
    },
    ...(raw.history && { history: raw.history.map(toMessage) }),
    ...(raw.artifacts && { artifacts: raw.artifacts.map((item: unknown) => artifactReply(item, modern)) }),
  };
}

async function delegate(route: Route, ctx: Context, operation: Delegation) {
  const { source, selector } = route;
  const { binding, localTask } = operation;
  const modern = source.version === '1.0';
  const { method, params } = remoteRequest(operation, ctx, modern);

  try {
    const { result } = await rpc(source, method, params, {
      signal: ctx.signal, headers: { 'a2a-version': source.version ?? '0.3' },
    });
    const { raw, isMessage } = unwrapReply(result, operation.action === 'send', modern);
    if (raw.contextId != null && typeof raw.contextId !== 'string') failed();
    if (binding?.contextId && raw.contextId && raw.contextId !== binding.contextId) failed();
    const remoteContext = raw.contextId || binding?.contextId;
    const contextId = binding?.localContext ?? (remoteContext ? contextPrefix + crypto.randomUUID() : undefined);
    const base: Binding = {
      selector, endpoint: new URL(source.url).href, tenant: ctx.principal.tenant,
      owner: ctx.principal.anonymous ? null : ctx.principal.id,
      contextId: remoteContext, localContext: contextId,
    };
    const store = ctx.gateway.options.state;
    if (isMessage) {
      if (raw.taskId && raw.taskId !== binding?.taskId) failed();
      const reply = messageReply(modern ? messageFromV1(raw) : raw, localTask, contextId);
      if (reply.role !== 'agent') failed();
      if (contextId) await store.set(key(ctx, contextId), base, ttl);
      if (localTask && binding?.taskId) await store.set(key(ctx, localTask), { ...base, taskId: binding.taskId }, ttl);
      return reply;
    }
    if (typeof raw.id !== 'string' || !raw.id || (binding?.taskId && binding.taskId !== raw.id)) failed();
    const id = localTask ?? taskPrefix + crypto.randomUUID();
    const task = taskReply(raw, id, base, modern);
    if (contextId) await store.set(key(ctx, contextId), base, ttl);
    await store.set(key(ctx, id), { ...base, taskId: raw.id }, ttl);
    return task;
  } catch {
    // Do not reflect upstream JSON-RPC errors, URLs or host transport details.
    failed();
  }
}

export async function federateA2A(local: Local, sources: FederatedA2A[]): Promise<NonNullable<Local>> {
  if (!sources.length) return local ?? {};
  const routes = new Map<string, Route>();
  const skills = [...(local?.skills ?? [])];
  const sets = await Promise.all(sources.map(async source => {
    try { return await discover({ ...source, scopes: source.scopes?.slice() }); }
    catch (error) { discoveryFailed(source); throw error; }
  }));
  for (const { route, skill } of sets.flat()) {
    if (routes.has(skill.id) || skills.some(entry => entry.id === skill.id)) {
      throw new Error('Duplicate federated A2A skill: ' + skill.id);
    }
    routes.set(skill.id, route);
    if (route.source.public === true && !route.source.scopes?.length) skills.push(skill);
  }

  async function task(id: string, ctx: Context, cancel: boolean) {
    if (!id.startsWith(taskPrefix)) {
      const fallback = cancel ? local?.onCancelTask : local?.onGetTask;
      return fallback ? fallback(id, ctx) : A2A_TASK_FALLTHROUGH;
    }
    const { route, binding } = await resolve(ctx, routes, id);
    return delegate(route, ctx, { action: cancel ? 'cancel' : 'get', binding, localTask: id });
  }

  return {
    ...local, skills,
    onGetTask: delegatedTaskLookup((id, ctx) => task(id, ctx, false)),
    onCancelTask: (id, ctx) => task(id, ctx, true),
    async onMessage(message, ctx) {
      const selected = message.metadata != null && Object.hasOwn(message.metadata, field);
      const selector = message.metadata?.[field];
      const task = typeof message.taskId === 'string' && message.taskId.startsWith(taskPrefix);
      const context = typeof message.contextId === 'string' && message.contextId.startsWith(contextPrefix);
      if (!selected && !task && !context) {
        if (!local?.onMessage) throw new A2ARequestError(RPC.unsupportedOperation, 'Select a federated agent skill.');
        return local.onMessage(message, ctx);
      }
      const prior = task || context ? await resolve(ctx, routes, (task ? message.taskId : message.contextId)!) : undefined;
      const route = selected && typeof selector === 'string' ? routes.get(selector) : prior?.route;
      if (!route || (selected && selector !== route.selector) || (prior && prior.route !== route) ||
          (message.taskId != null && !task) ||
          (message.contextId != null && message.contextId !== prior?.binding.localContext) ||
          (message.messageId != null && typeof message.messageId !== 'string') ||
          !message.parts.length || message.role !== 'user') invalid();
      if (!hasScopes(ctx.principal, route.source.scopes)) {
        throw new A2ARequestError(RPC.invalidRequest, 'Insufficient scope for this skill.');
      }
      const metadata = { ...message.metadata };
      delete metadata[field];
      delete metadata.owner;
      const outbound = {
        kind: 'message', role: 'user', messageId: message.messageId ?? crypto.randomUUID(), parts: message.parts,
        ...(Object.keys(metadata).length && { metadata }),
        ...(prior?.binding.taskId && { taskId: prior.binding.taskId }),
        ...(prior?.binding.contextId && { contextId: prior.binding.contextId }),
      };
      return delegate(route, ctx, {
        action: 'send', message: outbound, binding: prior?.binding, localTask: message.taskId ?? undefined,
      });
    },
  };
}
