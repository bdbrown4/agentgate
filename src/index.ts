// Public API of agentgate.
export { AgentGateway, createAgentGateway } from './gateway.ts';
export {
  defineConfig,
  resolveOptions,
  json,
  text,
} from './types.ts';
export type {
  GatewayOptions,
  ResolvedOptions,
  SiteInfo,
  ApiKey,
  AuthOptions,
  RateLimitOptions,
  CorsOptions,
  Principal,
  AuditEvent,
  OnEvent,
  ToolContext,
} from './types.ts';

export { authenticate, hasScopes, RateLimiter } from './middleware.ts';
export { validateJsonSchema } from './validate.ts';
export type { JsonSchema } from './validate.ts';

export { buildAiCatalog, buildMcpServerCard, catalogLinkTag, agentRobotsTxt, AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE, A2A_AGENT_CARD_TYPE } from './surfaces/ai-catalog.ts';
export { buildAgentCard } from './surfaces/a2a.ts';
export type { AgentSkill, AgentCard, A2AHandlers, A2ARequestContext } from './surfaces/a2a.ts';
export type { McpHandlers, McpTool, McpToolResult, McpResource, McpPrompt } from './surfaces/mcp.ts';
export { webMcpScript } from './surfaces/webmcp.ts';

export { expressMiddleware } from './adapters/express.ts';
export type { NextFunction } from './adapters/express.ts';
export { nodeHandler, toWebRequest, writeWebResponse } from './adapters/node.ts';
export { nextHandlers } from './adapters/next.ts';
export type { NextRouteHandlers } from './adapters/next.ts';
