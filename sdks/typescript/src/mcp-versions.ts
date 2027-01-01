// Shared by the server and both Doctor transports. Importing the version list
// must not load the gateway, its adapters or any host tools.
export const MCP_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** Latest bundled revision that uses initialize. */
export const MCP_LEGACY_VERSION = MCP_PROTOCOL_VERSIONS[1];
export const MCP_DEFAULT_VERSION = MCP_PROTOCOL_VERSIONS[0];
/** First revision with the stateless, per-request-metadata core (no initialize, no sessions). */
export const MCP_MODERN_VERSION = '2026-07-28';

/** Modern ("2026-07-28" and later) protocol versions sort after every legacy date. */
export function isModernMcpVersion(version: string): boolean {
  return version >= MCP_MODERN_VERSION;
}
