import { isRecord } from './doctor-tools.ts';
import { MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, isModernMcpVersion } from './mcp-versions.ts';

export const MCP_LEGACY_VERSION = MCP_PROTOCOL_VERSIONS[1];

export function versionList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(v => typeof v === 'string' && !!v.trim());
}

export function legacyOffered(value: unknown): boolean {
  return versionList(value) && value.every(v => !isModernMcpVersion(v))
    && value.some(v => MCP_PROTOCOL_VERSIONS.some(supported => supported === v));
}

// Shared validation returns only local diagnostics. Never echo a peer's data in
// a stdio error or retry a successful but malformed discovery as legacy.
export function handshakeProblem(result: Record<string, unknown>, modern: boolean) {
  if (modern) {
    if (result.resultType !== undefined && result.resultType !== 'complete') {
      return 'Expected a complete server/discover response.';
    }
    if (!versionList(result.supportedVersions) || !result.supportedVersions.includes(MCP_MODERN_VERSION) ||
        (result.protocolVersion !== undefined && result.protocolVersion !== MCP_MODERN_VERSION)) {
      return 'server/discover returned incompatible protocol versions.';
    }
  } else if (!MCP_PROTOCOL_VERSIONS.some(v => v === result.protocolVersion && !isModernMcpVersion(v))) {
    return 'The server negotiated an unsupported legacy version.';
  }
  if (result._meta !== undefined && !isRecord(result._meta)) return 'Invalid server metadata.';
  const info = result.serverInfo === undefined ? result._meta?.['io.modelcontextprotocol/serverInfo'] : result.serverInfo;
  if ((!modern || info !== undefined) &&
      (!isRecord(info) || typeof info.name !== 'string' || !info.name.trim() || typeof info.version !== 'string')) {
    return 'Invalid serverInfo. Supply a name and version.';
  }
  const capabilities = result.capabilities;
  if (!isRecord(capabilities) || (capabilities.tools !== undefined && !isRecord(capabilities.tools)) ||
      (result.instructions !== undefined && typeof result.instructions !== 'string')) {
    return 'Invalid server capabilities or instructions.';
  }
}

export function listingProblem(result: Record<string, unknown>, modern: boolean, count: number) {
  const { tools, resultType, cacheScope, ttlMs } = result;
  if (!Array.isArray(tools) || (resultType !== undefined && resultType !== 'complete')) {
    return 'Expected a complete tools/list result with a tools array.';
  }
  if (modern && (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 0 ||
      (cacheScope !== 'public' && cacheScope !== 'private'))) {
    return 'MCP 2026 tools/list requires a nonnegative integer ttlMs and public or private cacheScope.';
  }
  if (count + tools.length > 4096) return 'Listing exceeded 4096 tools.';
}
