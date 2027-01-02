import type { DoctorHandshake } from './doctor.ts';
import { legacyOffered, readHandshake, readToolPage, type NegotiatedServer } from './doctor-protocol.ts';
import { readListedTools } from './doctor-tools.ts';
import { isRecord } from './json-object.ts';
import { MCP_LEGACY_VERSION, MCP_MODERN_VERSION } from './mcp-versions.ts';
import { VERSION } from './version.ts';

// The website probe can inspect an endpoint. Only the separate, opt-in case
// runner can invoke a tool.
export interface ProbeRequest {
  jsonrpc: '2.0';
  id?: number;
  method: 'server/discover' | 'initialize' | 'notifications/initialized' | 'tools/list';
  params: object;
}

interface RpcOutcome {
  status: number;
  data: unknown;
  sessionId?: string;
}

export type SendProbe = (body: ProbeRequest, headers?: Record<string, string>) => Promise<RpcOutcome>;

export interface Connection extends NegotiatedServer {
  method: DoctorHandshake['method'];
  sessionId?: string;
}

const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
};

function isReply(data: unknown, id: number): data is Record<string, unknown> {
  return isRecord(data) && data.jsonrpc === '2.0' && data.id === id && !('method' in data);
}

function rpcResult({ status, data }: RpcOutcome, id: number) {
  if (status !== 200 || !isReply(data, id) || 'error' in data || !isRecord(data.result)) return;
  return data.result;
}

function connection(
  result: Record<string, unknown>,
  method: Connection['method'],
  sessionId?: string,
): Connection {
  const server = readHandshake(result, method === 'server/discover');
  if ('problem' in server) throw new Error(server.problem);
  return { ...server, method, sessionId };
}

export async function negotiate(send: SendProbe): Promise<Connection | undefined> {
  const discover = await send(
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } },
    { 'mcp-protocol-version': MCP_MODERN_VERSION, 'mcp-method': 'server/discover' },
  );
  const result = rpcResult(discover, 1);
  if (result && !legacyOffered(result.supportedVersions)) {
    return connection(result, 'server/discover', discover.sessionId);
  }

  // Only fall back on a legacy offer or a rejected discovery. A malformed
  // success must remain visible as a protocol failure.
  const error = isRecord(discover.data) ? discover.data.error : undefined;
  if (
    isRecord(error) &&
    error.code === -32022 &&
    !(isRecord(error.data) && legacyOffered(error.data.supported))
  ) {
    throw new Error('No compatible version in the server’s protocol rejection.');
  }
  if (!result && discover.status === 200) {
    if (
      !isReply(discover.data, 1) ||
      'result' in discover.data ||
      !isRecord(error) ||
      !Number.isSafeInteger(error.code) ||
      typeof error.message !== 'string'
    ) {
      throw new Error('Invalid server/discover response.');
    }
  }
  return initialize(send);
}

async function initialize(send: SendProbe): Promise<Connection | undefined> {
  const init = await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: {
      protocolVersion: MCP_LEGACY_VERSION,
      capabilities: {},
      clientInfo: { name: 'agentgate-doctor', version: VERSION },
    },
  });
  const result = rpcResult(init, 2);
  if (!result) return;
  const server = connection(result, 'initialize', init.sessionId);
  if (server.sessionId !== undefined && !/^[!-~]{1,2048}$/.test(server.sessionId))
    throw new Error('Invalid MCP session ID.');
  const notified = await send(
    {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    },
    {
      'mcp-protocol-version': server.protocolVersion,
      ...(server.sessionId ? { 'mcp-session-id': server.sessionId } : {}),
    },
  );
  if (notified.status < 200 || notified.status >= 300) {
    throw new Error('notifications/initialized returned HTTP ' + notified.status);
  }
  return server;
}

// Never compare a card to an empty fallback or a partial first page.
export async function listTools(send: SendProbe, server: Connection) {
  const modern = server.method === 'server/discover';
  const headers: Record<string, string> = {
    ...(server.sessionId ? { 'mcp-session-id': server.sessionId } : {}),
    'mcp-protocol-version': server.protocolVersion,
    ...(modern ? { 'mcp-method': 'tools/list' } : {}),
  };
  const tools: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const id = 3 + page;
    const params = modern ? { _meta: modernMeta, cursor } : { cursor };
    const reply = await send({ jsonrpc: '2.0', id, method: 'tools/list', params }, headers);
    if (reply.status !== 200) throw new Error('tools/list returned HTTP ' + reply.status);
    const result = rpcResult(reply, id);
    if (!result) {
      const error = isRecord(reply.data) ? reply.data.error : undefined;
      const code = isRecord(error) ? error.code : undefined;
      throw new Error(
        typeof code === 'number' ? 'tools/list RPC error ' + code : 'invalid tools/list JSON-RPC response',
      );
    }
    const listing = readToolPage(result, modern, tools.length);
    if ('problem' in listing) throw new Error(listing.problem);
    for (const tool of listing.tools) tools.push(tool);
    const { nextCursor } = listing;
    if (nextCursor === undefined) return readListedTools(tools, modern);
    if (
      typeof nextCursor !== 'string' ||
      !nextCursor ||
      nextCursor.length > 4096 ||
      cursors.has(nextCursor)
    ) {
      throw new Error('invalid or repeated tools/list nextCursor');
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error('tools/list exceeds 20 pages');
}
