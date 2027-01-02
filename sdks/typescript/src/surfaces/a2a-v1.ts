import { isRecord, objectValue, type JsonObject } from '../json-object.ts';

/**
 * A2A 1.0 wire conversions.
 *
 * The gateway uses A2A 0.3 JSON shapes internally. A 1.x request
 * (`A2A-Version: 1.x`) is translated in, handled by the same code path, and
 * translated back out. In ProtoJSON, enum names are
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

// Extensions can introduce new strings. Preserve values the gateway does not map.
function translate(names: Record<string, string>, value: unknown): unknown {
  return typeof value === 'string' && Object.hasOwn(names, value) ? names[value] : value;
}

/** A 1.0 part becomes the 0.3 part shape. */
export function partFromV1(part: unknown): unknown {
  if (!isRecord(part)) return part;
  const metadata = part.metadata != null ? { metadata: part.metadata } : {};
  if (typeof part.text === 'string') return { kind: 'text', text: part.text, ...metadata };
  if (part.data != null) return { kind: 'data', data: part.data, ...metadata };
  if (typeof part.url === 'string' || typeof part.raw === 'string') {
    const file = {
      ...(typeof part.url === 'string' ? { uri: part.url } : { bytes: part.raw }),
      ...(part.filename != null && { name: part.filename }),
      ...(part.mediaType != null && { mimeType: part.mediaType }),
    };
    return { kind: 'file', file, ...metadata };
  }
  return part; // already 0.3-shaped
}

/** A 1.0 message becomes the 0.3 message shape the handlers expect. */
export function messageFromV1(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const converted: Record<string, unknown> = {
    ...message,
    role: translate(ROLE_TO_V03, message.role),
    parts: Array.isArray(message.parts) ? message.parts.map(partFromV1) : message.parts,
  };
  if (Array.isArray(message.referenceTaskIds) && !message.referenceTaskIds.length) delete converted.referenceTaskIds;
  if (Array.isArray(message.extensions) && !message.extensions.length) delete converted.extensions;
  return converted;
}

interface RequestFields {
  method: string;
  params: JsonObject;
}

/** Convert the method and params. The transport owns the request ID. */
export function requestFromV1(request: RequestFields): RequestFields {
  if (!Object.hasOwn(A2A_V1_METHODS, request.method)) return request;
  const params = { ...request.params };
  if (params.message) params.message = messageFromV1(params.message);
  // ProtoJSON treats null fields as absent, including repeated output modes.
  if (params.configuration === null) delete params.configuration;
  else if (isRecord(params.configuration) && params.configuration.acceptedOutputModes === null) {
    params.configuration = { ...params.configuration, acceptedOutputModes: undefined };
  }
  return { method: A2A_V1_METHODS[request.method], params };
}

export function partToV1(part: unknown): unknown {
  if (!isRecord(part)) return part;
  const metadata = part.metadata != null ? { metadata: part.metadata } : {};
  switch (part.kind) {
    case 'text':
      return { text: part.text, ...metadata };
    case 'data':
      return { data: part.data, ...metadata };
    case 'file': {
      const file = objectValue(part.file);
      if (!file) return part;
      const info = {
        ...metadata,
        ...(file.name != null && { filename: file.name }),
        ...(file.mimeType != null && { mediaType: file.mimeType }),
      };
      if (file.uri != null) return { url: file.uri, ...info };
      if (file.bytes != null) return { raw: file.bytes, ...info };
      return part;
    }
    default:
      return part;
  }
}

export function messageToV1(message: unknown): unknown {
  if (!isRecord(message)) return message;
  const out: Record<string, unknown> = {
    messageId: message.messageId,
    role: translate(ROLE_TO_V1, message.role),
    parts: Array.isArray(message.parts) ? message.parts.map(partToV1) : message.parts,
  };
  if (message.contextId) out.contextId = message.contextId;
  if (message.taskId) out.taskId = message.taskId;
  if (message.metadata != null) out.metadata = message.metadata;
  if (Array.isArray(message.extensions) && message.extensions.length) out.extensions = message.extensions;
  if (Array.isArray(message.referenceTaskIds) && message.referenceTaskIds.length) out.referenceTaskIds = message.referenceTaskIds;
  return out;
}

export function artifactToV1(artifact: unknown): unknown {
  if (!isRecord(artifact)) return artifact;
  const out: Record<string, unknown> = {
    artifactId: artifact.artifactId,
    parts: Array.isArray(artifact.parts) ? artifact.parts.map(partToV1) : artifact.parts,
  };
  if (artifact.name) out.name = artifact.name;
  if (artifact.description) out.description = artifact.description;
  if (artifact.metadata != null) out.metadata = artifact.metadata;
  return out;
}

export function statusToV1(status: unknown): unknown {
  if (!isRecord(status)) return status;
  const out: Record<string, unknown> = { state: translate(STATE_TO_V1, status.state) };
  if (status.message) out.message = messageToV1(status.message);
  if (status.timestamp) out.timestamp = status.timestamp;
  return out;
}

export function taskToV1(task: unknown): unknown {
  if (!isRecord(task)) return task;
  const out: Record<string, unknown> = {
    id: task.id,
    contextId: task.contextId,
    status: statusToV1(task.status),
  };
  if (task.artifacts != null) {
    if (!Array.isArray(task.artifacts)) throw new TypeError('Expected an array of task artifacts');
    out.artifacts = task.artifacts.map(artifactToV1);
  }
  if (task.history != null) {
    if (!Array.isArray(task.history)) throw new TypeError('Expected an array of task messages');
    out.history = task.history.map(messageToV1);
  }
  if (task.metadata != null) out.metadata = task.metadata;
  return out;
}

/** One 0.3 event (task, status-update, artifact-update, message) as a 1.0 StreamResponse. */
export function streamEventToV1(event: unknown): unknown {
  if (!isRecord(event)) return event;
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
          ...(event.metadata != null ? { metadata: event.metadata } : {}),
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
          ...(event.metadata != null ? { metadata: event.metadata } : {}),
        },
      };
    default:
      // A bare message from the agent.
      return { message: messageToV1(event) };
  }
}

/** The 1.0 response payload for message/send: `{task}` or `{message}`. */
export function sendResultToV1(result: unknown) {
  if (isRecord(result) && (result.kind === 'task' || result.kind === 'status-update')) {
    return { task: taskToV1(result) };
  }
  return { message: messageToV1(result) };
}
