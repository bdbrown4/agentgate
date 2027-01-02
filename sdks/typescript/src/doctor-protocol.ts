import { isRecord } from './json-object.ts';
import { MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, isModernMcpVersion } from './mcp-versions.ts';

export function versionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && !!v.trim());
}

export function legacyOffered(value: unknown): boolean {
  return (
    versionList(value) &&
    value.every((v) => !isModernMcpVersion(v)) &&
    value.some((v) => MCP_PROTOCOL_VERSIONS.some((supported) => supported === v))
  );
}

export interface NegotiatedServer {
  protocolVersion: string;
  serverName?: string;
  serverVersion?: string;
  instructions?: string;
  hasTools: boolean;
}

interface ProtocolProblem {
  problem: string;
}

// Both transports consume only the fields validated here. Diagnostics must
// stay local because a stdio peer can put secrets in an error or a result.
export function readHandshake(
  result: Record<string, unknown>,
  modern: boolean,
): NegotiatedServer | ProtocolProblem {
  const protocolVersion = modern ? MCP_MODERN_VERSION : result.protocolVersion;
  if (modern) {
    if (result.resultType !== undefined && result.resultType !== 'complete') {
      return { problem: 'Expected a complete server/discover response.' };
    }
    if (
      !versionList(result.supportedVersions) ||
      !result.supportedVersions.includes(MCP_MODERN_VERSION) ||
      (result.protocolVersion !== undefined && result.protocolVersion !== MCP_MODERN_VERSION)
    ) {
      return { problem: 'server/discover returned incompatible protocol versions.' };
    }
  }
  if (
    typeof protocolVersion !== 'string' ||
    (!modern && !MCP_PROTOCOL_VERSIONS.some((v) => v === protocolVersion && !isModernMcpVersion(v)))
  ) {
    return { problem: 'The server negotiated an unsupported legacy version.' };
  }

  if (result._meta !== undefined && !isRecord(result._meta)) return { problem: 'Invalid server metadata.' };
  const info =
    result.serverInfo === undefined
      ? result._meta?.['io.modelcontextprotocol/serverInfo']
      : result.serverInfo;
  let serverName: string | undefined;
  let serverVersion: string | undefined;
  if (!modern || info !== undefined) {
    if (
      !isRecord(info) ||
      typeof info.name !== 'string' ||
      !info.name.trim() ||
      typeof info.version !== 'string'
    ) {
      return { problem: 'Invalid serverInfo. Supply a name and version.' };
    }
    // Legacy reports take the name only from the top-level serverInfo.
    if (modern || result.serverInfo !== undefined) serverName = info.name;
    serverVersion = info.version;
  }
  const { capabilities, instructions } = result;
  if (
    !isRecord(capabilities) ||
    (capabilities.tools !== undefined && !isRecord(capabilities.tools)) ||
    (instructions !== undefined && typeof instructions !== 'string')
  ) {
    return { problem: 'Invalid server capabilities or instructions.' };
  }
  return {
    protocolVersion,
    serverName,
    serverVersion,
    instructions,
    hasTools: capabilities.tools !== undefined,
  };
}

interface ToolPage {
  tools: unknown[];
  nextCursor: unknown;
}

export function readToolPage(
  result: Record<string, unknown>,
  modern: boolean,
  count: number,
): ToolPage | ProtocolProblem {
  const { tools, resultType, cacheScope, ttlMs } = result;
  if (!Array.isArray(tools) || (resultType !== undefined && resultType !== 'complete')) {
    return { problem: 'Expected a complete tools/list result with a tools array.' };
  }
  if (
    modern &&
    (typeof ttlMs !== 'number' ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 0 ||
      (cacheScope !== 'public' && cacheScope !== 'private'))
  ) {
    return {
      problem: 'MCP 2026 tools/list requires a nonnegative integer ttlMs and public or private cacheScope.',
    };
  }
  if (count + tools.length > 4096) return { problem: 'Listing exceeded 4096 tools.' };
  return { tools, nextCursor: result.nextCursor };
}
