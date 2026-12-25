import { compileCompactSchema } from '../compact-schema.ts';
import { cleanMetadata } from '../metadata.ts';
import { MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, type McpTool, type McpToolResult } from '../surfaces/mcp.ts';
import { VERSION } from '../version.ts';
import { compileParamHeaders, fieldValue } from './params.ts';
import { closeSession, rpc } from './http.ts';
import { discoveryFailed, observeContract, observeVersion } from './inventory.ts';
import type { FederatedMcp } from './types.ts';

type McpRequest = (method: string, params: Record<string, unknown>, fields?: Record<string, string>) => Promise<unknown>;
type Descriptor = Pick<McpTool, 'title' | 'description' | 'inputSchema' | 'outputSchema'>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(reason: string): never {
  throw new Error('MCP federation: ' + reason);
}

// Never share legacy session state between callers. A page sequence uses one
// session, and a tool call uses its own session with exactly one tools/call.
async function withConnection<T>(
  source: FederatedMcp, signal: AbortSignal, run: (request: McpRequest) => Promise<T>, startup = false,
): Promise<T> {
  if (source.protocolVersion === MCP_MODERN_VERSION) {
    return run(async (method, params, fields) => {
      const headers: Record<string, string> = { 'mcp-protocol-version': MCP_MODERN_VERSION, 'mcp-method': method };
      if (method === 'tools/call') {
        headers['mcp-name'] = fieldValue(String(params.name));
        Object.assign(headers, fields);
      }
      const _meta = {
        'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSION,
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      return (await rpc(source, method, { ...params, _meta }, { headers, signal })).result;
    });
  }

  const init = await rpc(source, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agentgate', version: VERSION },
  }, { signal });
  const session = init.headers.get('mcp-session-id');
  const headers: Record<string, string> = {};
  if (session) headers['mcp-session-id'] = session;
  // The host can finish an interrupted call before the upstream RPC unwinds.
  // Start a single, separately bounded DELETE as soon as that happens.
  let closing = false;
  function close() {
    if (!session || closing) return;
    closing = true;
    void closeSession(source, headers).catch(() => {});
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    const version = init.result?.protocolVersion;
    if (!MCP_PROTOCOL_VERSIONS.includes(version) || version === MCP_MODERN_VERSION) {
      invalid('unsupported legacy protocol revision');
    }
    if (startup) observeVersion(source, version, init.result?.serverInfo?.version, true);
    headers['mcp-protocol-version'] = version;
    await rpc(source, 'notifications/initialized', {}, { headers, signal, notification: true });
    return await run(async (method, params) => (await rpc(source, method, params, { headers, signal })).result);
  } finally {
    // A slow DELETE must not make a completed operation look like a timeout.
    signal.removeEventListener('abort', close);
    close();
  }
}

function objectSchema(value: unknown): McpTool['inputSchema'] {
  if (!record(value) || value.type !== 'object' || Object.hasOwn(value, '~standard')) invalid('expected an object schema');
  return value as McpTool['inputSchema'];
}

// Copy wire descriptors explicitly. A remote server cannot select local
// authorization, approval, timeouts, executable schemas or compact projections.
function descriptor(raw: Record<string, unknown>): Descriptor {
  const tool: Descriptor = { inputSchema: objectSchema(raw.inputSchema) };
  if (typeof raw.title === 'string') tool.title = cleanMetadata(raw.title, 256);
  if (typeof raw.description === 'string') tool.description = cleanMetadata(raw.description);
  if (raw.outputSchema !== undefined) {
    const output = objectSchema(raw.outputSchema);
    tool.outputSchema = compileCompactSchema(output)?.full ?? output;
  }
  if (raw.annotations !== undefined) {
    // Reject malformed contracts as before, but never copy remote hints to the host.
    if (!record(raw.annotations)) invalid('invalid tool annotations');
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      const value = raw.annotations[key];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') invalid('invalid tool hint');
    }
  }
  return tool;
}

async function discover(source: FederatedMcp, request: McpRequest) {
  if (source.protocolVersion === MCP_MODERN_VERSION) {
    const info = await request('server/discover', {});
    if (!record(info) || !Array.isArray(info.supportedVersions) || !info.supportedVersions.includes(MCP_MODERN_VERSION)) {
      invalid('peer does not advertise the selected protocol revision');
    }
    const server = record(info._meta) && info._meta['io.modelcontextprotocol/serverInfo'] || info.serverInfo;
    observeVersion(source, MCP_MODERN_VERSION, record(server) ? server.version : undefined);
  }
  const selected = new Map<string, Descriptor>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await request('tools/list', cursor === undefined ? {} : { cursor });
    if (!record(result) || !Array.isArray(result.tools)) invalid('invalid tools/list result');
    for (const raw of result.tools) {
      if (!record(raw) || typeof raw.name !== 'string') invalid('missing tool name');
      if (!Object.hasOwn(source.tools, raw.name)) continue;
      if (selected.has(raw.name)) invalid('duplicate selected tool');
      selected.set(raw.name, descriptor(raw));
    }
    if (result.nextCursor === undefined) return selected;
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) {
      invalid('invalid or repeated tools/list cursor');
    }
    cursor = result.nextCursor;
    cursors.add(cursor);
  }
  invalid('tools/list exceeds 20 pages');
}

function checkedResult(result: unknown): McpToolResult {
  if (!record(result) || result.error !== undefined || (result.isError !== undefined && result.isError !== false) ||
      (result.resultType !== undefined && result.resultType !== 'complete') ||
      !Array.isArray(result.content) || !result.content.every(part => record(part) && typeof part.type === 'string') ||
      (result.structuredContent !== undefined && !record(result.structuredContent))) invalid('invalid tool response');
  return {
    content: result.content,
    ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
  };
}

/** Import a host-selected subset in local configuration order. Discovery never calls a business tool. */
export async function importMcp(source: FederatedMcp): Promise<McpTool[]> {
  try {
    const tools = await selectedTools(source);
    observeContract(source, tools);
    return tools;
  } catch (error) {
    discoveryFailed(source);
    throw error;
  }
}

async function selectedTools(source: FederatedMcp): Promise<McpTool[]> {
  const signal = AbortSignal.timeout(source.timeoutMs ?? 30_000);
  const selected = await withConnection(source, signal, request => discover(source, request), true);
  return Object.entries(source.tools).map(([name, policy]) => {
    const tool = selected.get(name);
    if (!tool) invalid('missing selected tool ' + source.namespace + '__' + name);
    const bindings = source.protocolVersion === MCP_MODERN_VERSION ? compileParamHeaders(tool.inputSchema) : undefined;
    return {
      ...tool,
      name: source.namespace + '__' + name,
      ...(policy.annotations && { annotations: { ...policy.annotations } }),
      ...(policy.public === true ? { public: true } : {}),
      ...(policy.scopes ? { scopes: [...policy.scopes] } : {}),
      ...(policy.requiresApproval ? { requiresApproval: true } : {}),
      ...(source.timeoutMs ? { timeoutMs: source.timeoutMs } : {}),
      async handler(args, ctx) {
        try {
          return await withConnection(source, ctx.signal, async request =>
            checkedResult(await request('tools/call', { name, arguments: args }, bindings?.(args))));
        } catch {
          return { isError: true, content: [{ type: 'text', text: 'The upstream MCP tool could not complete the request.' }] };
        }
      },
    };
  });
}
