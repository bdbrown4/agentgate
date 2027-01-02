import type { AgentGateway } from '../gateway.ts';
import { isStandardSchema, type InputSchema, type Principal, type StandardSchemaV1 } from '../types.ts';
import type { JsonSchema } from '../validate.ts';

/**
 * The JSON Schema to advertise in tools/list and WebMCP. A Standard Schema is converted
 * with the mcp.jsonSchema option when provided, else advertised permissively.
 */
export function toolJsonSchema(
  schema: InputSchema,
  convert?: (schema: StandardSchemaV1) => JsonSchema,
): JsonSchema {
  if (!isStandardSchema(schema)) return schema;
  return convert?.(schema) ?? { type: 'object' };
}

// Cards and list methods must expose the same fields to a caller. Project
// each collection separately so listing prompts never converts a tool schema.
export function listTools(
  gateway: AgentGateway,
  principal: Principal,
  convert?: (schema: StandardSchemaV1) => JsonSchema,
) {
  return gateway.visibleTools(principal).map(({ handler, ...tool }) => ({
    ...tool,
    inputSchema: toolJsonSchema(tool.inputSchema, convert),
  }));
}

export function listResources(gateway: AgentGateway, principal: Principal) {
  return gateway.registry.resources
    .list()
    .filter((resource) => gateway.canRead(principal, resource))
    .map(({ read, scopes, ...resource }) => resource);
}

export function listPrompts(gateway: AgentGateway, principal: Principal) {
  return gateway.registry.prompts
    .list()
    .filter((prompt) => gateway.canRead(principal, prompt))
    .map(({ get, scopes, ...prompt }) => prompt);
}
