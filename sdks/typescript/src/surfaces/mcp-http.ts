import { objectValue, type JsonObject } from '../json-object.ts';
import { mediaPreferences } from '../accept.ts';
import { isModernMcpVersion, MCP_PROTOCOL_VERSIONS } from '../mcp-versions.ts';
import { json, type Principal, type ToolContext } from '../types.ts';

type MessageId = string | number | null;

export function messageId(body: JsonObject): MessageId {
  return typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
}

export interface McpMessage {
  body: JsonObject;
  principal: Principal;
  request: Request;
  sessionId?: string;
  modern: boolean;
  clientCapabilities: JsonObject;
  progress?: ToolContext['progress'];
  scope?: AbortSignal;
}

type Dispatch = (message: McpMessage) => Promise<Response>;

interface PostContext {
  request: Request;
  principal: Principal;
  readJson: () => Promise<unknown>;
  sessions: ReadonlyMap<string, { principal: string; protocolVersion?: string }>;
  extraVersions?: string[];
  dispatch: Dispatch;
}

const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';

/** Decode the `=?base64?…?=` header sentinel (Streamable HTTP value encoding). */
function decodeHeaderValue(value: string): string {
  const match = /^=\?base64\?(.*)\?=$/.exec(value);
  return match ? Buffer.from(match[1], 'base64').toString('utf8') : value;
}

/** One SSE frame carrying a JSON-RPC message (MCP Streamable HTTP). */
export function frame(message: unknown): string {
  return `event: message\ndata: ${JSON.stringify(message)}\n\n`;
}

export function sessionNotFound(): Response {
  return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }, 404);
}

export function badRequest(message: string): Response {
  return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }, 400);
}

/** MCP 2026-07-28: required HTTP headers are missing or disagree with the body. */
function headerMismatch(message: string, id: string | number | null = null): Response {
  return json({ jsonrpc: '2.0', id, error: { code: -32020, message } }, 400);
}

/** MCP 2026-07-28: a request is missing required per-request metadata. */
function invalidModernParams(message: string, id: string | number | null = null): Response {
  return json({ jsonrpc: '2.0', id, error: { code: -32602, message } }, 400);
}

export function error(id: string | number | null, code: number, message: string, data?: unknown): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function modernCapabilities(
  request: Request,
  body: JsonObject,
  meta: JsonObject | undefined,
  versionHeader: string | null,
  requestedVersion: string,
): JsonObject | Response {
  const bodyId = messageId(body);
  const metaVersion = meta?.[PROTOCOL_VERSION_META];
  if (!versionHeader) return headerMismatch('MCP-Protocol-Version header is required');
  const caps = objectValue(meta?.[CLIENT_CAPABILITIES_META]);
  if (typeof metaVersion !== 'string' || !caps) {
    return invalidModernParams(
      `Invalid params: a ${requestedVersion} request must carry io.modelcontextprotocol/protocolVersion and io.modelcontextprotocol/clientCapabilities in _meta`,
      bodyId,
    );
  }
  if (metaVersion !== versionHeader) {
    return headerMismatch(
      `MCP-Protocol-Version header '${versionHeader}' does not match _meta protocolVersion '${metaVersion}'`,
      bodyId,
    );
  }
  const methodHeader = request.headers.get('mcp-method');
  if (!methodHeader || methodHeader !== body.method) {
    return headerMismatch(
      `Mcp-Method header '${methodHeader ?? ''}' does not match body method '${String(body.method)}'`,
      bodyId,
    );
  }
  const params = objectValue(body.params);
  const nameSource =
    body.method === 'tools/call'
      ? params?.name
      : body.method === 'resources/read'
        ? params?.uri
        : body.method === 'prompts/get'
          ? params?.name
          : undefined;
  if (nameSource !== undefined) {
    const nameHeader = request.headers.get('mcp-name');
    if (!nameHeader || decodeHeaderValue(nameHeader) !== nameSource) {
      return headerMismatch(
        `Mcp-Name header '${nameHeader ?? ''}' does not match body value '${String(nameSource)}'`,
        bodyId,
      );
    }
  }
  return caps;
}

// Progress needs a live stream. A dedicated abort scope cancels only the tool
// started by this POST, even if another connection reuses its request id.
function streamProgress(message: McpMessage, progressToken: unknown, dispatch: Dispatch): Response {
  const encoder = new TextEncoder();
  const scope = new AbortController();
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
        write({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: value,
            ...(total === undefined ? {} : { total }),
            ...(message ? { message } : {}),
          },
        });
      };
      const response = await dispatch({ ...message, progress, scope: scope.signal });
      if (response.status !== 202) write(await response.json());
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    },
    cancel() {
      scope.abort('disconnect');
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', vary: 'Accept' },
  });
}

async function reply(response: Response, stream: boolean): Promise<Response> {
  response.headers.append('vary', 'Accept');
  if (!stream || !response.body) return response;
  const payload = await response.json();
  const frames = Array.isArray(payload) ? payload.map(frame).join('') : frame(payload);
  response.headers.set('content-type', 'text/event-stream');
  response.headers.set('cache-control', 'no-cache');
  return new Response(frames, response);
}

async function batch(
  items: unknown[],
  message: McpMessage,
  dispatch: Dispatch,
  stream: boolean,
  sessionVersion?: string,
) {
  const versionHeader = message.request.headers.get('mcp-protocol-version');
  // JSON-RPC batching was removed in MCP 2025-06-18: refuse it once the
  // client has negotiated that version or later. The session's agreed
  // version counts even when the request carries no header.
  if (versionHeader && sessionVersion && versionHeader !== sessionVersion) {
    return badRequest(
      `MCP-Protocol-Version ${versionHeader} does not match the negotiated session version ${sessionVersion}`,
    );
  }
  const effectiveVersion = versionHeader ?? sessionVersion;
  if (effectiveVersion && effectiveVersion >= '2025-06-18') {
    return reply(
      error(null, -32600, `JSON-RPC batches are not supported in MCP ${effectiveVersion}`),
      stream,
    );
  }
  if (!items.length || items.length > 256)
    return reply(error(null, -32600, 'Invalid or unsupported batch'), stream);
  const responses = await Promise.all(
    items.map((item) => dispatch({ ...message, body: objectValue(item) ?? {} })),
  );
  const payloads = [];
  for (const res of responses) {
    if (res.status !== 202) payloads.push(await res.json());
  }
  // Only notifications/responses in the batch: 202, no body (spec).
  if (!payloads.length) return new Response(null, { status: 202 });
  return reply(json(payloads), stream);
}

export async function serveMcpPost(context: PostContext): Promise<Response> {
  const { request, principal, sessions, dispatch } = context;
  let payload: unknown;
  try {
    payload = await context.readJson();
  } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  }
  const body = objectValue(payload) ?? {};
  const meta = objectValue(objectValue(body.params)?._meta);
  const metaVersion = meta?.[PROTOCOL_VERSION_META];
  const versionHeader = request.headers.get('mcp-protocol-version');
  const requestedVersion = versionHeader ?? (typeof metaVersion === 'string' ? metaVersion : undefined);
  const modern = typeof requestedVersion === 'string' && isModernMcpVersion(requestedVersion);
  const bodyId = messageId(body);
  const sessionId = request.headers.get('mcp-session-id') ?? undefined;
  // A modern request ignores even a supplied legacy session id.
  const session = !modern && sessionId ? sessions.get(sessionId) : undefined;
  if (!modern && sessionId && session?.principal !== principal.id) return sessionNotFound();

  const supported = [...(context.extraVersions ?? []), ...MCP_PROTOCOL_VERSIONS];
  if (versionHeader && !supported.includes(versionHeader)) {
    if (modern) {
      return json(
        {
          jsonrpc: '2.0',
          id: bodyId,
          error: {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported: supported, requested: versionHeader },
          },
        },
        400,
      );
    }
    return badRequest(`Unsupported MCP-Protocol-Version: ${versionHeader}`);
  }

  const clientCapabilities = modern
    ? modernCapabilities(request, body, meta, versionHeader, requestedVersion)
    : {};
  if (clientCapabilities instanceof Response) return clientCapabilities;
  const message: McpMessage = { body, principal, request, sessionId, modern, clientCapabilities };

  const [sse, rpc] = mediaPreferences(
    request.headers.get('accept') || 'application/json',
    'text/event-stream',
    'application/json',
  );
  if (!sse.quality && !rpc.quality) {
    // Reject before dispatch: a client may retry this request with a different Accept.
    return json(
      {
        jsonrpc: '2.0',
        id: bodyId,
        error: { code: -32000, message: 'Accept must allow application/json or text/event-stream' },
      },
      406,
      { vary: 'Accept' },
    );
  }
  const progressToken = meta?.progressToken;
  // On a tie prefer JSON unless the caller explicitly accepts progress SSE.
  const streamReply =
    sse.quality > rpc.quality || (sse.quality === rpc.quality && sse.explicit && progressToken !== undefined);
  if (streamReply && progressToken !== undefined && body.method === 'tools/call' && body.id !== undefined) {
    return streamProgress(message, progressToken, dispatch);
  }
  if (Array.isArray(payload)) return batch(payload, message, dispatch, streamReply, session?.protocolVersion);
  // Frame only after dispatch to preserve initialize's session id, discovery
  // cache headers and bodyless notification acknowledgements.
  return reply(await dispatch(message), streamReply);
}
