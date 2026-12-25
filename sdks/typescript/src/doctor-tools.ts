import { isRecord, schemaIssue } from './doctor-schema.ts';
export { isRecord };

/** Compare the two caller-specific MCP descriptions without executing a tool. */
type JsonObject = Record<string, unknown>;
type ToolIndex = Map<string, JsonObject>;


const hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const subschemas = new Set([
  'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'items', 'prefixItems',
  'additionalItems', 'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else', 'contentSchema',
]);

// Only treat arrays as unordered in the corresponding schema keywords. In
// particular, a property or a literal object can itself have a key "required".
type Context = 'schema' | 'schemaMap' | 'dependentRequired' | 'schemaSet' | 'valueSet' | 'data';
function childContext(context: Context, key: string): Context {
  if (context === 'schemaMap') return 'schema';
  if (context === 'dependentRequired') return 'valueSet';
  if (context !== 'schema') return 'data';
  if (schemaMaps.has(key)) return 'schemaMap';
  if (subschemas.has(key)) return 'schema';
  if (key === 'dependentRequired') return 'dependentRequired';
  if (key === 'allOf' || key === 'anyOf' || key === 'oneOf') return 'schemaSet';
  if (key === 'required' || key === 'type' || key === 'enum') return 'valueSet';
  return 'data';
}

export function canonical(value: unknown, context: Context, depth = 0): string {
  if (depth > 128) throw new Error('nesting exceeds 128 levels');
  if (Array.isArray(value)) {
    const child = context === 'schemaSet' || context === 'schema' ? 'schema' : 'data';
    const entries = value.map((item) => canonical(item, child, depth + 1));
    if (context === 'schemaSet' || context === 'valueSet') entries.sort();
    return '[' + entries.join(',') + ']';
  }
  if (!isRecord(value)) return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ':' + canonical(value[key], childContext(context, key), depth + 1),
  ).join(',') + '}';
}

function summarize(issues: string[]): string {
  const first = issues.slice(0, 6).map((issue) => issue.slice(0, 200));
  if (issues.length > first.length) first.push('+' + (issues.length - first.length) + ' more');
  return first.join('; ');
}

/** Keep Unicode names readable without permitting terminal control characters. */
export function validDoctorToolName(name: unknown): name is string {
  return typeof name === 'string' && !!name &&
    !/[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name);
}

function indexTools(value: unknown, issues: string[], modern: boolean): ToolIndex {
  const budget = { left: 100_000 };
  const tools: ToolIndex = new Map();
  if (!Array.isArray(value)) {
    issues.push('missing or invalid tools array');
    return tools;
  }
  for (const [index, tool] of value.entries()) {
    if (!isRecord(tool) || !validDoctorToolName(tool.name)) {
      issues.push('invalid tools[' + index + '].name');
      continue;
    }
    const name = tool.name;
    if (tools.has(name)) {
      issues.push('duplicate tool ' + name);
      continue;
    }
    tools.set(name, tool);
    for (const field of ['inputSchema', 'outputSchema']) {
      const schema = tool[field];
      if ((field === 'outputSchema' && schema === undefined) || budget.left < 0) continue;
      const problem = (field === 'inputSchema' || !modern) && isRecord(schema) && schema.type !== 'object'
        ? 'requires type "object"' : schemaIssue(schema, budget);
      if (problem) issues.push(name + ' ' + field + ' ' + problem);
    }
    for (const field of ['description', 'title']) {
      if (tool[field] !== undefined && typeof tool[field] !== 'string') issues.push(name + ' invalid ' + field);
    }
    const annotations = tool.annotations;
    if (annotations !== undefined) {
      if (!isRecord(annotations)) issues.push(name + ' invalid annotations');
      else for (const hint of hints) {
        if (hint in annotations && typeof annotations[hint] !== 'boolean') issues.push(name + ' invalid annotations.' + hint);
      }
    }
  }
  return tools;
}

export function readListedTools(value: unknown, modern: boolean): ToolIndex {
  const issues: string[] = [];
  const tools = indexTools(value, issues, modern);
  if (issues.length) throw new Error(summarize(issues));
  return tools;
}

// Recognize the documented SDK convention, without trying to resolve arbitrary
// schema references or inferring a compact mode from an unrelated property.
function offersCompact(tool: JsonObject): boolean {
  const schema = tool.inputSchema;
  if (!isRecord(schema) || !isRecord(schema.properties)) return false;
  const mode = schema.properties.responseMode;
  if (!isRecord(mode)) return false;
  const types = Array.isArray(mode.type) ? mode.type : [mode.type];
  if (mode.type !== undefined && !types.includes('string')) return false;
  const both = (values: unknown[]) => values.includes('compact') && values.includes('full');
  if (Array.isArray(mode.enum)) return both(mode.enum);
  return [mode.oneOf, mode.anyOf].some(choices =>
    Array.isArray(choices) && both(choices.map(choice => isRecord(choice) && choice.const)));
}

// Accept JSON, Markdown and ordinary prose. An isolated adjective such as
// "compact cars" or a hint buried in the parameter description is insufficient.
const compactOption = /\bresponseMode\b[\s"'`:=]*(?:to\s+)?["'`]?\bcompact\b/i;
const compactWording = /\bcompact\b["'`]?\s+(?:mode|responses?|results?|output|format|repl(?:y|ies))\b/i;
const compactAdvice = /\b(?:prefer|use|choose)\s+["'`]?compact\b["'`]?(?=\s+(?:for|when|unless|to|if)\b|[.,;!]|$)/i;
function mentionsCompact(text: unknown): boolean {
  return typeof text === 'string' && (compactOption.test(text) || compactWording.test(text) || compactAdvice.test(text));
}

/** Return only public tool names. Never copy instruction or schema text into a finding. */
export function compactGuidance(listed: ToolIndex, instructions: unknown) {
  const eligible = [...listed].filter(([, tool]) => offersCompact(tool));
  if (!eligible.length) return;
  const missing = new Set<string>();
  for (const [name, tool] of eligible) {
    if (!mentionsCompact(tool.description)) missing.add(name);
  }
  if (missing.size && typeof instructions === 'string') {
    // A recommendation for a different tool must not mask missing guidance.
    for (const clause of instructions.split(/[;\r\n]|[.!?](?=\s|$)|,\s*(?:then|and|but)\b/i)) {
      if (!mentionsCompact(clause)) continue;
      const names = (clause.match(/[\w.-]+/g) ?? []).filter(word => listed.has(word));
      for (const name of names) missing.delete(name);
      if (!names.length && eligible.length === 1) missing.clear();
      if (!missing.size) break;
    }
  }
  return { count: eligible.length, missing: summarize([...missing]) };
}

export function toolCardDifferences(body: string, listed: ToolIndex, modern: boolean): string {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch {
    return 'card is not JSON';
  }
  const issues: string[] = [];
  const card = indexTools(isRecord(document) ? document.tools : undefined, issues, modern);
  for (const name of listed.keys()) if (!card.has(name)) issues.push('missing tool ' + name);
  for (const name of card.keys()) if (!listed.has(name)) issues.push('extra tool ' + name);
  for (const [name, tool] of listed) {
    const advertised = card.get(name);
    if (!advertised) continue;
    for (const field of ['inputSchema', 'outputSchema', 'annotations']) {
      const left = tool[field], right = advertised[field];
      const context = field === 'annotations' ? 'data' : 'schema';
      try {
        if (canonical(left, context) === canonical(right, context)) continue;
      } catch {
        issues.push(name + ' ' + field + ' too deeply nested to compare');
        continue;
      }
      if (field === 'annotations' && isRecord(left) && isRecord(right)) {
        const changed = [...hints, 'title'].filter((key) => left[key] !== right[key]);
        if (changed.length) {
          issues.push(name + ' differs in ' + changed.map((key) => 'annotations.' + key).join(', '));
          continue;
        }
      }
      issues.push(name + ' differs in ' + field);
    }
  }
  return summarize(issues);
}
