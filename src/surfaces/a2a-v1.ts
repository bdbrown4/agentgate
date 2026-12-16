/**
 * A2A 1.0 wire conversions.
 *
 * The gateway speaks the A2A 0.3 JSON shapes natively; a 1.x request
 * (`A2A-Version: 1.x`) is translated in, handled by the same code path, and
 * translated back out. The 1.0 line is proto-JSON: enum names are
 * `TASK_STATE_*` / `ROLE_*`, parts are a oneof (`text` / `data` / `url` /
 * `raw`) without `kind`, and method names are PascalCase.
 *
 * Verified against the official `@a2a-js/sdk` 1.3.0 client in
 * `test/independent-clients.test.ts`.
 */

export const A2A_V1_METHODS: Record<string, string> = {
  SendMessage: 'message/send',
  SendStreamingMessage: 'message/stream',
  GetTask: 'tasks/get',
  CancelTask: 'tasks/cancel',
};

const STATE_TO_V1: Record<string, string> = {
  submitted: 'TASK_STATE_SUBMITTED',
  working: 'TASK_STATE_WORKING',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  canceled: 'TASK_STATE_CANCELED',
  'input-required': 'TASK_STATE_INPUT_REQUIRED',
  rejected: 'TASK_STATE_REJECTED',
  'auth-required': 'TASK_STATE_AUTH_REQUIRED',
};

const ROLE_TO_V1: Record<string, string> = { user: 'ROLE_USER', agent: 'ROLE_AGENT' };

const ROLE_TO_V03: Record<string, string> = { ROLE_USER: 'user', ROLE_AGENT: 'agent', user: 'user', agent: 'agent' };

/** A 1.0 part becomes the 0.3 part shape. */
export function partFromV1(part: any): any {
  if (!part || typeof part !== 'object') return part;
  if (typeof part.text === 'string') return { kind: 'text', text: part.text };
  if (part.data !== undefined) return { kind: 'data', data: part.data };
  if (typeof part.url === 'string') return { kind: 'file', file: { uri: part.url } };
  if (typeof part.raw === 'string') return { kind: 'file', file: { bytes: part.raw } };
  return part; // already 0.3-shaped
}

/** A 1.0 message becomes the 0.3 message shape the handlers expect. */
export function messageFromV1(message: any): any {
  if (!message || typeof message !== 'object') return message;
  const converted: Record<string, unknown> = {
    ...message,
    role: ROLE_TO_V03[message.role] ?? message.role,
    parts: Array.isArray(message.parts) ? message.parts.map(partFromV1) : message.parts,
  };
  if (Array.isArray(message.referenceTaskIds) && !message.referenceTaskIds.length) delete converted.referenceTaskIds;
  if (Array.isArray(message.extensions) && !message.extensions.length) delete converted.extensions;
  return converted;
}

/** A 1.0 JSON-RPC request body becomes the equivalent 0.3 body. */
export function requestFromV1(body: any): any {
  const method = A2A_V1_METHODS[body?.method];
  if (!method) return body; // unknown: let the dispatcher answer method-not-found
  const params = { ...(body.params ?? {}) };
  if (params.message) params.message = messageFromV1(params.message);
  // ProtoJSON treats null fields as absent, including repeated output modes.
  if (params.configuration === null) delete params.configuration;
  else if (params.configuration?.acceptedOutputModes === null) {
    params.configuration = { ...params.configuration, acceptedOutputModes: undefined };
  }
  return { jsonrpc: '2.0', id: body.id, method, params };
}

// ── 0.3 → 1.0 ─────────────────────────────────────────────────────────

export function partToV1(part: any): any {
  if (!part || typeof part !== 'object') return part;
  switch (part.kind) {
    case 'text':
      return { text: part.text };
    case 'data':
      return { data: part.data };
    case 'file':
      if (part.file?.uri !== undefined) return { url: part.file.uri };
      if (part.file?.bytes !== undefined) return { raw: part.file.bytes };
      return part;
    default:
      return part;
  }
}

export function messageToV1(message: any): any {
  if (!message || typeof message !== 'object') return message;
  const out: Record<string, unknown> = {
    messageId: message.messageId,
    role: ROLE_TO_V1[message.role] ?? message.role,
    parts: Array.isArray(message.parts) ? message.parts.map(partToV1) : message.parts,
  };
  if (message.contextId) out.contextId = message.contextId;
  if (message.taskId) out.taskId = message.taskId;
  if (message.metadata !== undefined) out.metadata = message.metadata;
  if (message.extensions?.length) out.extensions = message.extensions;
  if (message.referenceTaskIds?.length) out.referenceTaskIds = message.referenceTaskIds;
  return out;
}

export function artifactToV1(artifact: any): any {
  if (!artifact || typeof artifact !== 'object') return artifact;
  const out: Record<string, unknown> = {
    artifactId: artifact.artifactId,
    parts: Array.isArray(artifact.parts) ? artifact.parts.map(partToV1) : artifact.parts,
  };
  if (artifact.name) out.name = artifact.name;
  if (artifact.description) out.description = artifact.description;
  if (artifact.metadata !== undefined) out.metadata = artifact.metadata;
  return out;
}

export function statusToV1(status: any): any {
  if (!status || typeof status !== 'object') return status;
  const out: Record<string, unknown> = { state: STATE_TO_V1[status.state] ?? status.state };
  if (status.message) out.message = messageToV1(status.message);
  if (status.timestamp) out.timestamp = status.timestamp;
  return out;
}

export function taskToV1(task: any): any {
  if (!task || typeof task !== 'object') return task;
  const out: Record<string, unknown> = {
    id: task.id,
    contextId: task.contextId,
    status: statusToV1(task.status),
  };
  if (task.artifacts !== undefined) out.artifacts = task.artifacts.map(artifactToV1);
  if (task.history !== undefined) out.history = task.history.map(messageToV1);
  if (task.metadata !== undefined) out.metadata = task.metadata;
  return out;
}

/** One 0.3 event (task, status-update, artifact-update, message) as a 1.0 StreamResponse. */
export function streamEventToV1(event: any): any {
  if (!event || typeof event !== 'object') return event;
  switch (event.kind) {
    case 'task':
      return { task: taskToV1(event) };
    case 'status-update':
      return {
        statusUpdate: {
          taskId: event.taskId,
          contextId: event.contextId,
          status: statusToV1(event.status),
          final: Boolean(event.final),
          ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
        },
      };
    case 'artifact-update':
      return {
        artifactUpdate: {
          taskId: event.taskId,
          contextId: event.contextId,
          artifact: artifactToV1(event.artifact),
          append: Boolean(event.append),
          lastChunk: Boolean(event.lastChunk),
          ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
        },
      };
    default:
      // A bare message from the agent.
      return { message: messageToV1(event) };
  }
}

/** The 1.0 response payload for message/send: `{task}` or `{message}`. */
export function sendResultToV1(result: any): any {
  if (result && typeof result === 'object' && result.kind === 'task') return { task: taskToV1(result) };
  if (result && typeof result === 'object' && result.kind === 'status-update') return { task: taskToV1(result) };
  return { message: messageToV1(result) };
}
