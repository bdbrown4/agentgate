// Public API of agentgate.
export { AgentGateway, ConfigurationError, createAgentGateway } from './gateway.ts';
export type { PluginApi, GatewayPlugin } from './gateway.ts';
export {
  defineConfig,
  isStandardSchema,
  resolveOptions,
  json,
  text,
} from './types.ts';
export type {
  GatewayOptions,
  GatewayHooks,
  ToolCallHookContext,
  HookToolResult,
  ResolvedOptions,
  SiteInfo,
  ApiKey,
  AuthOptions,
  OAuthOptions,
  AuthorizeRequest,
  RateLimitOptions,
  CorsOptions,
  Principal,
  AuditEvent,
  OnEvent,
  ToolContext,
  StandardSchemaV1,
  StandardSchemaProps,
  StandardSchemaIssue,
  StandardSchemaResult,
  InputSchema,
  InferToolArgs,
} from './types.ts';

export { OAuthServer } from './oauth.ts';
export type { RegisteredClient } from './oauth.ts';

export { Registry, RegistryConflictError } from './registry.ts';
export type { ToolProvider } from './registry.ts';
export { buildRegistryManifest, validateRegistryManifest, REGISTRY_SCHEMA_URL } from './registry-manifest.ts';
export type { RegistryManifest } from './registry-manifest.ts';

export type { Authenticator } from './types.ts';
export { authenticate, hasScopes, RateLimiter } from './middleware.ts';
export { jwtAuthenticator } from './auth/jwt.ts';
export type { JwtAuthenticatorOptions } from './auth/jwt.ts';
export { introspectionAuthenticator } from './auth/introspection.ts';
export type { IntrospectionAuthenticatorOptions } from './auth/introspection.ts';
export { MemoryStore } from './state.ts';
export type { StateStore } from './state.ts';
export { ApprovalGate, hashArguments, stableStringify } from './approval.ts';
export type { ApprovalRecord, ApprovalOutcome } from './approval.ts';
export { ToolPolicy, policyPresets } from './policy.ts';
export type { PolicyDecision, PolicyEffect, PolicyOptions, PolicyRule } from './policy.ts';
export { OperationJournal, OperationConflictError, OperationTransitionError } from './operations.ts';
export type { BeginOperationInput, OperationRecord, OperationStatus, RetryOutcome } from './operations.ts';
export type { ApprovalOptions, ApprovalRequest, ApprovalChannel, ApprovalDelivery, ApprovalNotice, Approver, ApprovableRecord } from './types.ts';
export { importOpenApiTools } from './importers/openapi.ts';
export type { OpenApiDocument, OpenApiImportOptions, OpenApiOperation, OpenApiParameter } from './importers/openapi.ts';
export { validateJsonSchema } from './validate.ts';
export type { JsonSchema } from './validate.ts';
export { analyzeToolResult, pickFields, selectResponse } from './efficiency.ts';
export type { EfficiencyOptions, EfficiencyReport, ResponseMode } from './efficiency.ts';

export { buildAiCatalog, buildMcpServerCard, buildMcpConnectionCard, mcpServerCardUrl, catalogLinkTag, agentRobotsTxt, AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE, A2A_AGENT_CARD_TYPE, SERVER_CARD_SCHEMA_URL } from './surfaces/ai-catalog.ts';
export { buildAgentCard, MemoryTaskStore, createStateTaskStore } from './surfaces/a2a.ts';
export { a2aReplyModes, a2aReplyParts, type A2AReplyPart } from './a2a-reply.ts';
export type { AgentSkill, AgentCard, A2AHandlers, A2ARequestContext, A2ATask, A2ATaskStore, TaskState } from './surfaces/a2a.ts';
export type { McpHandlers, McpTool, McpToolAnnotations, McpToolResult, McpResource, McpPrompt, McpRuntime } from './surfaces/mcp.ts';
export { webMcpScript } from './surfaces/webmcp.ts';
export { buildPublicDescription, renderAgentsPage, renderAgentsMarkdown, renderLlmsTxtGuide, escapeHtml, prefersMarkdown } from './surfaces/guides.ts';
export type { PublicDescription, PublicDescriptionOptions, PublicGuideFact, PublicGuideTool } from './surfaces/guides.ts';
export { renderLlmsTxt } from './surfaces/llms-txt.ts';
export { discoveryLinks, parseLinkHeader, mergeLinkHeader, mergeVary, agentDiscoveryHeaders, agentHeadTags, agentNotice } from './discovery.ts';
export { probeSite, formatDoctorReport, DoctorUsageError } from './doctor.ts';
export type { DoctorAssessments } from './doctor-assessments.ts';
export type { DoctorOptions, DoctorReport, DoctorCheck, DoctorCheckStatus, DoctorSummary, DoctorHandshake, DoctorSurface, DiscoverySource } from './doctor.ts';
export type { DiscoveryLinks, DiscoveryLinkOptions, DiscoveryPage, LinkEntry, AgentNoticeOptions } from './discovery.ts';
export { estimateMarkdownTokens, markdownHeaders, markdownPage } from './markdown.ts';
export type { MarkdownOptions, MarkdownPageOptions } from './markdown.ts';
export { webMcpForm } from './forms.ts';
export type { WebMcpFormOptions, WebMcpFieldOptions } from './forms.ts';
export { catalogProductJsonLd, catalogMenuJsonLd, serializeJsonLd } from './catalog-markup.ts';
export type { CatalogBusiness, CatalogPickup, CatalogProduct } from './catalog-markup.ts';
export { contentSignal, contentSignalHeaders } from './signals.ts';
export type { ContentSignals } from './signals.ts';
export { createAgentCounter, createMcpAnalytics } from './traffic.ts';
export type { McpAnalytics, McpAnalyticsOptions, McpCount, McpSource, McpOutcome } from './traffic.ts';
export type { AgentCount, AgentCounterOptions, AgentSurface, CountOptions } from './traffic.ts';
export { publicDocumentHandler } from './public-documents.ts';
export type { PublicDocument, PublicDocumentOptions } from './public-documents.ts';

export { expressMiddleware } from './adapters/express.ts';
export type { NextFunction } from './adapters/express.ts';
export { nodeHandler, toWebRequest, writeWebResponse } from './adapters/node.ts';
export { nextHandlers } from './adapters/next.ts';
export type { NextRouteHandlers } from './adapters/next.ts';
