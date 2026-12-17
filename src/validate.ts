import { matchesFormat } from './schema-formats.ts';
import { compilePattern } from './schema-pattern.ts';

// The built-in validator implements the subset documented in docs/validation.md.
export interface JsonSchema {
  /** Opt a named output property out of automatically generated compact results. */
  'x-agentgate-compact'?: 'omit';
  type?: string | readonly string[];
  properties?: Record<string, Schema>;
  required?: readonly string[];
  items?: Schema;
  enum?: readonly unknown[];
  const?: unknown;
  pattern?: string;
  format?: string;
  allOf?: readonly Schema[];
  anyOf?: readonly Schema[];
  oneOf?: readonly Schema[];
  $ref?: string;
  $defs?: Record<string, Schema>;
  definitions?: Record<string, Schema>;
  minimum?: number;
  maximum?: number;
  /** Boolean modifiers are accepted only through the OpenAPI 3.0 importer. */
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minLength?: number;
  maxLength?: number;
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
}

type Schema = JsonSchema | boolean;

// An unsupported or malformed schema must not count as a non-matching branch.
// Otherwise oneOf could accept an argument simply because another branch failed to run.
class SchemaError extends Error {}
class WorkLimitError extends SchemaError {}

interface Context {
  root: Schema;
  patterns: Map<string, ReturnType<typeof compilePattern>>;
  patternWork: number;
  patternSource: number;
  strictFormats: boolean;
  remaining: number;
}

function consume(ctx: Context, depth: number): void {
  if (depth > 64) throw new SchemaError('schema nesting or cyclic $ref exceeds the depth limit');
  if (--ctx.remaining < 0) throw new WorkLimitError('schema validation exceeds the work limit');
}

const unsupported = new Set([
  'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas', 'dependencies',
  'minProperties', 'maxProperties', 'propertyNames', 'patternProperties', 'unevaluatedProperties',
  'additionalItems', 'prefixItems', 'contains', 'minContains', 'maxContains', 'unevaluatedItems',
  'multipleOf', '$dynamicRef', '$recursiveRef',
]);

// A reference is a URI fragment containing a JSON Pointer within the original
// tool schema. Decode the fragment before unescaping each individual token.
function resolve(root: Schema, ref: string): Schema {
  if (typeof ref !== 'string' || !ref.startsWith('#')) throw new SchemaError('only local $ref pointers are supported');
  let pointer: string;
  try {
    pointer = decodeURIComponent(ref.slice(1));
  } catch {
    throw new SchemaError('malformed $ref fragment');
  }
  if (pointer === '') return root;
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw new SchemaError('invalid $ref pointer');
  let node: unknown = root;
  for (const token of pointer.slice(1).split('/')) {
    const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) throw new SchemaError('unresolved $ref');
    node = (node as Record<string, unknown>)[key];
  }
  if (typeof node === 'boolean') return node;
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new SchemaError('invalid $ref target');
  return node as JsonSchema;
}

function matchesPattern(ctx: Context, source: string, value: string): boolean {
  if (typeof source !== 'string' || source.length > 512) throw new SchemaError('invalid or oversized pattern');
  if (value.length > 4096) throw new SchemaError('pattern input exceeds the length limit');
  ctx.patternWork -= (source.length + 1) * (value.length + 1);
  if (ctx.patternWork < 0) throw new WorkLimitError('pattern validation exceeds the work limit');
  let matches = ctx.patterns.get(source);
  if (!matches) {
    ctx.patternSource -= source.length + 1;
    if (ctx.patternSource < 0) throw new WorkLimitError('pattern compilation exceeds the work limit');
    try {
      matches = compilePattern(source);
    } catch (error) {
      if (error instanceof SyntaxError) throw new SchemaError(error.message);
      throw error;
    }
    ctx.patterns.set(source, matches);
  }
  return matches(value);
}

function actualType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Key-order-insensitive structural equality (enum values are JSON). */
function deepEqual(a: unknown, b: unknown, ctx: Context, depth: number): boolean {
  consume(ctx, depth);
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) &&
    deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], ctx, depth + 1));
}

// Use canonical JSON keys to avoid pairwise comparisons for uniqueItems.
// Sorting object keys preserves structural equality across property orders.
function itemKey(value: unknown, ctx: Context, depth: number): string {
  consume(ctx, depth);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => itemKey(item, ctx, depth + 1)).join(',') + ']';
  const object = value as Record<string, unknown>;
  return '{' + Object.keys(object).sort().map(key =>
    JSON.stringify(key) + ':' + itemKey(object[key], ctx, depth + 1)).join(',') + '}';
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: throw new SchemaError('unsupported type');
  }
}

function context(root: Schema, remaining: number, strictFormats = false): Context {
  return { root, remaining, strictFormats, patterns: new Map(), patternWork: 4_000_000, patternSource: 32_768 };
}

// A tool can return many more records than it accepts. Give the built-in
// validator a separate bounded budget for results. Never expose output values
// or diagnostics from a custom validator to clients.
export function validateOutputSchema(
  schema: JsonSchema,
  value: unknown,
  custom?: (schema: JsonSchema, value: unknown) => string | null,
): 'invalid' | 'limit' | null {
  if (custom) return custom(schema, value) === null ? null : 'invalid';
  try {
    return validate(schema, value, '$', context(schema, 500_000), 0) === null ? null : 'invalid';
  } catch (error) {
    if (error instanceof WorkLimitError) return 'limit';
    if (error instanceof SchemaError) return 'invalid';
    throw error;
  }
}

/**
 * Returns the first problem found, or null when the value is valid.
 * Unknown string formats are annotations unless strictFormats is true.
 * Known string formats are checked in both modes.
 */
export function validateJsonSchema(
  schema: Schema | undefined,
  value: unknown,
  path = '$',
  options: { strictFormats?: boolean } = {},
): string | null {
  if (schema === undefined) return null;
  try {
    return validate(schema, value, path, context(schema, 50_000, options.strictFormats === true), 0);
  } catch (error) {
    if (error instanceof SchemaError) return `${path}: ${error.message}. Check the tool schema or configure a custom validator.`;
    throw error;
  }
}

function validate(schema: Schema, value: unknown, path: string, ctx: Context, depth: number): string | null {
  consume(ctx, depth);
  if (typeof schema === 'boolean') return schema ? null : `${path}: not allowed`;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new SchemaError('invalid schema');
  // A branch with an incompatible explicit type cannot match, even if it
  // also has constraints that would require a custom validator.
  if (schema.type !== undefined) {
    const types = typeof schema.type === 'string' ? [schema.type] : schema.type;
    if (!Array.isArray(types) || !types.length) throw new SchemaError('invalid type');
    let matched = false;
    for (const type of types) if (matchesType(value, type)) matched = true;
    if (!matched) return `${path}: expected ${types.join(' or ')}, got ${actualType(value)}`;
  }
  for (const key of Object.keys(schema)) {
    if (unsupported.has(key)) throw new SchemaError('unsupported JSON Schema keyword ' + key);
  }
  for (const key of ['exclusiveMinimum', 'exclusiveMaximum'] as const) {
    const bound = schema[key];
    if (bound === undefined) continue;
    if (typeof bound !== 'number' || !Number.isFinite(bound)) throw new SchemaError('invalid ' + key);
    if (typeof value === 'number') {
      if (key === 'exclusiveMinimum' && value <= bound) return `${path}: must be > ${bound}`;
      if (key === 'exclusiveMaximum' && value >= bound) return `${path}: must be < ${bound}`;
    }
  }

  if (schema.$ref !== undefined) {
    const problem = validate(resolve(ctx.root, schema.$ref), value, path, ctx, depth + 1);
    if (problem) return problem;
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const options = schema[keyword];
    if (options === undefined) continue;
    if (!Array.isArray(options) || !options.length) throw new SchemaError('invalid ' + keyword);
    let matches = 0;
    for (const option of options) {
      const problem = validate(option, value, path, ctx, depth + 1);
      if (!problem) matches++;
      else if (keyword === 'allOf') return problem + ' (allOf)';
    }
    if (keyword === 'anyOf' && !matches) return `${path}: must match at least one schema in anyOf`;
    if (keyword === 'oneOf' && matches !== 1) return `${path}: must match exactly one schema in oneOf`;
  }

  if (Object.hasOwn(schema, 'const') && !deepEqual(schema.const, value, ctx, depth)) {
    return `${path}: must equal const`;
  }
  if (schema.enum && !schema.enum.some((option) => deepEqual(option, value, ctx, depth))) {
    return `${path}: must be one of ${schema.enum.map((o) => JSON.stringify(o)).join(', ')}`;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined || schema.maxLength !== undefined) {
      const length = Array.from(value).length;
      if (schema.minLength !== undefined && length < schema.minLength) return `${path}: must be at least ${schema.minLength} characters`;
      if (schema.maxLength !== undefined && length > schema.maxLength) return `${path}: must be at most ${schema.maxLength} characters`;
    }
    if (schema.pattern !== undefined && !matchesPattern(ctx, schema.pattern, value)) return `${path}: does not match pattern`;
    if (schema.format !== undefined) {
      if (typeof schema.format !== 'string') throw new SchemaError('format must be a string');
      const matched = matchesFormat(schema.format, value);
      if (matched === undefined && ctx.strictFormats) {
        throw new SchemaError('unsupported string format ' + JSON.stringify(schema.format));
      }
      if (matched === false) return `${path}: invalid ${schema.format} format`;
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path}: must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path}: must be <= ${schema.maximum}`;
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path}: must have at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: must have at most ${schema.maxItems} items`;
    if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') throw new SchemaError('invalid uniqueItems');
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i++) {
        const key = itemKey(value[i], ctx, depth + 1);
        if (seen.has(key)) return `${path}[${i}]: duplicate item (uniqueItems)`;
        seen.add(key);
      }
    }
    if (schema.items !== undefined) {
      for (let i = 0; i < value.length; i++) {
        const problem = validate(schema.items, value[i], `${path}[${i}]`, ctx, depth + 1);
        if (problem) return problem;
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      // hasOwn, not `in`: `required: ['constructor']` must not pass on {}.
      if (!Object.hasOwn(record, key)) return `${path}.${key}: required`;
    }
    for (const [key, child] of Object.entries(record)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        const problem = validate(schema.properties[key], child, `${path}.${key}`, ctx, depth + 1);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${path}.${key}: not allowed`;
      } else if (typeof schema.additionalProperties === 'object') {
        const problem = validate(schema.additionalProperties, child, `${path}.${key}`, ctx, depth + 1);
        if (problem) return problem;
      }
    }
  }

  return null;
}
