// Media types shared by the surfaces that serve discovery documents.
// Kept in their own module so a surface can name the type it serves without
// importing another surface (ai-catalog.ts re-exports them for compatibility).

/** AI Catalog document (https://ai-catalog.io/spec/). */
export const AI_CATALOG_TYPE = 'application/ai-catalog+json';
/** MCP server card (SEP-2127). */
export const MCP_SERVER_CARD_TYPE = 'application/mcp-server-card+json';
/** The Server Card schema the public connection card conforms to. */
export const SERVER_CARD_SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
/** A2A agent card. */
export const A2A_AGENT_CARD_TYPE = 'application/a2a-agent-card+json';
