import { compileCompactSchema } from './compact-schema.ts';
import { isStandardSchema, type InputSchema, type StandardSchemaV1 } from './types.ts';
import type { McpTool } from './surfaces/mcp.ts';
import type { JsonSchema } from './validate.ts';

const guidance = 'Use responseMode: "compact" for a smaller result. Omit it for the full result.';

/** Compile once per registration. Leave authored schemas and manual response modes untouched. */
export function compactTool(
  tool: Pick<McpTool<InputSchema>, 'inputSchema' | 'outputSchema' | 'description'>,
  convert?: (schema: StandardSchemaV1) => JsonSchema,
) {
  if (!tool.outputSchema) return;
  const projection = compileCompactSchema(tool.outputSchema);
  if (!projection) return;

  const input = isStandardSchema(tool.inputSchema) ? convert?.(tool.inputSchema) : tool.inputSchema;
  if (!input || input.type !== 'object') {
    throw new TypeError(
      'Automatic compact mode needs an object input schema. For Standard Schema, provide mcp.jsonSchema.',
    );
  }
  if (input.properties?.responseMode !== undefined || input.required?.includes('responseMode')) {
    throw new TypeError('The responseMode input is already in use. Choose manual or automatic compact mode.');
  }
  // A root constraint can reject the generated option even though it never
  // reaches the application. Leave complex input contracts to manual tools.
  if (
    [
      '$ref',
      '$dynamicRef',
      '$recursiveRef',
      'allOf',
      'anyOf',
      'oneOf',
      'not',
      'if',
      'const',
      'enum',
      'minProperties',
      'maxProperties',
      'patternProperties',
      'dependentSchemas',
      'dependentRequired',
      'dependencies',
      'propertyNames',
    ].some((key) => Object.hasOwn(input, key))
  ) {
    throw new TypeError(
      'Automatic compact mode needs a plain object input. Use manual compact mode for complex constraints.',
    );
  }
  const responseMode = {
    type: 'string',
    enum: ['full', 'compact'],
    default: 'full',
    description: 'Choose compact to omit optional detail. Full is the default.',
  };
  const descriptor = {
    description: [tool.description?.trim(), guidance].filter(Boolean).join(' '),
    inputSchema: { ...input, properties: { ...input.properties, responseMode } },
    // Optional fields let a compact result match both branches.
    outputSchema: { type: 'object' as const, anyOf: [projection.full, projection.schema] },
  };
  return { ...projection, descriptor };
}
