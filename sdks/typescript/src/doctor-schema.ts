export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const maps = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const groups = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const children = new Set(['items', 'additionalProperties', 'contains', 'propertyNames', 'not',
  'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema']);
const strings = new Set(['title', 'description', '$ref', '$schema', '$id', 'pattern', 'format']);
const sizes = new Set(['minLength', 'maxLength', 'minItems', 'maxItems', 'minContains', 'maxContains',
  'minProperties', 'maxProperties']);
const bounds = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);

// Check the shapes of schema keywords, never instance data. Do not resolve
// references, compile patterns or include property names or values in output.
export function schemaIssue(schema: unknown, budget: { left: number }, depth = 0): string | undefined {
  if (depth > 48 || --budget.left < 0) return 'exceeds inspection limits';
  if (depth && typeof schema === 'boolean') return;
  if (!isRecord(schema)) return depth ? 'invalid subschema' : 'missing or invalid object schema';
  for (const key of Object.keys(schema)) {
    const value = schema[key];
    if (--budget.left < 0) return 'exceeds inspection limits';
    if (key === 'type' || key === 'required') {
      const entries = key === 'type' && typeof value === 'string' ? [value] : value;
      if (!Array.isArray(entries) || (key === 'type' && !entries.length)) return 'invalid ' + key;
      budget.left -= entries.length;
      if (budget.left < 0) return 'exceeds inspection limits';
      if (!entries.every(v => typeof v === 'string' && (key === 'required' || types.has(v))) ||
          new Set(entries).size !== entries.length) return 'invalid ' + key;
      // An unlisted field may still be legal in an open or pattern-based schema.
      if (key === 'required' && schema.additionalProperties === false && !schema.patternProperties &&
          entries.some(v => !isRecord(schema.properties) || !Object.hasOwn(schema.properties, v))) {
        return 'required field excluded by additionalProperties';
      }
    } else if (maps.has(key) || groups.has(key)) {
      let parts: unknown[];
      if (maps.has(key)) {
        if (!isRecord(value)) return 'invalid ' + key;
        parts = Object.values(value);
      } else {
        if (!Array.isArray(value) || !value.length) return 'invalid ' + key;
        parts = value;
      }
      for (const child of parts) {
        const issue = schemaIssue(child, budget, depth + 1);
        if (issue) return issue;
      }
    } else if (children.has(key)) {
      const issue = schemaIssue(value, budget, depth + 1);
      if (issue) return issue;
    } else if (strings.has(key) && typeof value !== 'string') {
      return 'invalid ' + key;
    } else if (sizes.has(key) && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
      return 'invalid ' + key;
    } else if (bounds.has(key) && !Number.isFinite(value)) {
      return 'invalid ' + key;
    } else if (key === 'uniqueItems' && typeof value !== 'boolean') {
      return 'invalid uniqueItems';
    } else if (key === 'enum' && !Array.isArray(value)) {
      return 'invalid enum';
    }
  }
}
