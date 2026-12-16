import type { JsonSchema } from './validate.ts';

const marker = 'x-agentgate-compact';
type Plan = { full: JsonSchema; omit?: false; schema: JsonSchema; project(value: unknown): unknown };
type Change = Plan | { full: JsonSchema; omit: true };

// Walk schema positions only. Literal examples, defaults, consts and enum values
// can contain a key named x-agentgate-compact without requesting a projection.
const schemaMaps = ['$defs', 'definitions', 'patternProperties', 'dependentSchemas', 'dependencies'];
const branches = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const references = ['$ref', '$dynamicRef', '$recursiveRef', '$id', '$anchor', '$dynamicAnchor', '$recursiveAnchor'];
const subschemas = [
  'not', 'if', 'then', 'else', 'contains', 'propertyNames', 'additionalProperties',
  'additionalItems', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema',
];
const coupledConstraints = [
  ...branches, 'not', 'if', 'then', 'else', 'const', 'enum', 'dependencies', 'dependentRequired',
  'dependentSchemas', 'minProperties', 'maxProperties', 'patternProperties', 'propertyNames',
  'unevaluatedProperties', 'contains', 'minContains', 'maxContains', 'additionalItems', 'unevaluatedItems',
];

function unsupported(reason: string): never {
  throw new TypeError(`${marker}: ${reason}. Use a manual compact response for complex shapes.`);
}

/**
 * Compile a projection once, at tool registration. The caller validates the
 * full JSON result first. Only changed containers are copied, so unmarked
 * optional fields and open-object extensions are preserved.
 */
export function compileCompactSchema(schema: JsonSchema): {
  full: JsonSchema & { type: 'object' };
  schema: JsonSchema & { type: 'object' };
  project(value: Record<string, unknown>): Record<string, unknown>;
} | undefined {
  const plans = new Map<JsonSchema, Change | 'visiting' | undefined>();
  let hasReference = false;

  function visit(input: unknown, property = false): Change | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const node = input as JsonSchema;
    const omit = Object.hasOwn(node, marker);
    if (omit && (!property || node[marker] !== 'omit')) unsupported('use "omit" only on a named property schema');
    if (plans.has(node)) {
      const cached = plans.get(node);
      if (cached !== 'visiting') return cached;
      hasReference = true;
      return;
    }
    // Shared subtrees can appear at many different paths in authored schemas.
    plans.set(node, 'visiting');
    if (references.some(key => Object.hasOwn(node, key))) hasReference = true;

    // An annotation inside a definition or a branch cannot be mapped to one
    // unconditional path in a response. Do not silently ignore such markers.
    for (const key of schemaMaps) {
      const map = node[key];
      if (map && typeof map === 'object' && Object.values(map).some(child => visit(child))) unsupported(key);
    }
    for (const key of [...branches, 'items']) {
      const options = node[key];
      if (Array.isArray(options) && options.some(child => visit(child))) unsupported(key + ' alternatives');
    }
    for (const key of subschemas) if (visit(node[key])) unsupported(key);

    const changes = new Map<string, Change>();
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const step = visit(child, true);
      if (step) changes.set(key, step);
    }
    const item = visit(node.items);
    if (!omit && !changes.size && !item) {
      plans.set(node, undefined);
      return;
    }

    // Strict validators must see ordinary JSON Schema in both branches.
    // An omitted parent can itself contain annotated property schemas.
    const full = { ...node };
    delete full[marker];
    if (changes.size) {
      full.properties = { ...node.properties };
      for (const [key, step] of changes) full.properties[key] = step.full;
    }
    if (item) full.items = item.full;
    if (omit) {
      const step = { full, omit: true } as const;
      plans.set(node, step);
      return step;
    }
    if (item?.omit || (item && changes.size)) unsupported('ambiguous object and array schema');
    const kind = item ? 'array' : 'object';
    const types = typeof node.type === 'string' ? [node.type] : node.type;
    if (types && (!types.includes(kind) || types.some(t => t !== kind && t !== 'null'))) unsupported('expected ' + kind);
    const constraint = coupledConstraints.find(key => Object.hasOwn(node, key));
    if (constraint) unsupported('cannot project through ' + constraint);

    const compact: JsonSchema = { ...node };
    // Whole-container samples describe the full result, including dropped fields.
    delete compact.default;
    delete compact.example;
    delete compact.examples;
    let plan: Plan;
    if (item) {
      compact.items = item.schema;
      // Distinct full records can become identical once an image or ID is omitted.
      delete compact.uniqueItems;
      plan = { full, schema: compact, project: value => Array.isArray(value) ? value.map(item.project) : value };
    } else {
      const properties = { ...node.properties };
      for (const [key, step] of changes) {
        if (!step.omit) properties[key] = step.schema;
        else if (node.additionalProperties === false) delete properties[key];
        // In an open object, deleting this rule would allow the omitted key
        // back as an extension, even if its value violates the full schema.
        else properties[key] = false;
      }
      compact.properties = properties;
      if (node.required) compact.required = node.required.filter(key => !changes.get(key)?.omit);
      plan = {
        full,
        schema: compact,
        project(value) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
          const copy: Record<string, unknown> = { ...value };
          for (const [key, step] of changes) {
            if (step.omit) delete copy[key];
            else if (Object.hasOwn(copy, key)) copy[key] = step.project(copy[key]);
          }
          return copy;
        },
      };
    }
    plans.set(node, plan);
    return plan;
  }

  const root = visit(schema);
  if (!root) return;
  if (root.omit || schema.type !== 'object') unsupported('expected an object root');
  // Nesting both shapes under anyOf would rebase local pointers and repeat
  // schema identifiers or anchors inside a single public contract.
  if (hasReference) unsupported('cannot project schemas with references, identifiers or anchors');
  return {
    full: { ...root.full, type: 'object' },
    schema: { ...root.schema, type: 'object' },
    project: value => root.project(value) as Record<string, unknown>,
  };
}
