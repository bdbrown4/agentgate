/** Compile MCP 2026-07-28 parameter bindings from the selected remote schema.
 * A named object path identifies one value. Array and branch paths cannot. */
type Field = { path: string[]; name: string; type: 'integer' | 'boolean' | 'string' };
const maps = new Set(['$defs', 'definitions', 'patternProperties', 'dependentSchemas', 'dependencies']);
const schemas = new Set([
  'items', 'prefixItems', 'additionalItems', 'additionalProperties', 'unevaluatedItems',
  'unevaluatedProperties', 'contains', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not',
  'if', 'then', 'else', 'contentSchema',
]);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function fieldValue(value: string): string {
  if (/[\ud800-\udfff]/u.test(value)) throw new Error('Invalid MCP header text');
  if (/[^ -~]|^ | $/.test(value) || (value.startsWith('=?base64?') && value.endsWith('?='))) {
    return '=?base64?' + Buffer.from(value, 'utf8').toString('base64') + '?=';
  }
  return value;
}

export function compileParamHeaders(schema: unknown) {
  const fields: Field[] = [];
  const used = new Set<string>();

  function visit(node: unknown, path: string[] | undefined, depth: number) {
    if (depth > 128) throw new Error('MCP parameter schema too deep');
    if (!object(node)) return;
    if (Object.hasOwn(node, 'x-mcp-header')) {
      const name = node['x-mcp-header'];
      const type = node.type;
      if (!path?.length || typeof name !== 'string' || !/^[!#$%&'*+.^_\x60|~0-9a-zA-Z-]+$/.test(name) ||
          used.has(name.toLowerCase()) || (type !== 'string' && type !== 'integer' && type !== 'boolean')) {
        throw new Error('Invalid MCP parameter header annotation');
      }
      used.add(name.toLowerCase());
      fields.push({ name: 'mcp-param-' + name.toLowerCase(), type, path });
    }
    for (const [key, nested] of Object.entries(node)) {
      if ((key === 'properties' || maps.has(key)) && object(nested)) {
        for (const [part, value] of Object.entries(nested)) {
          visit(value, key === 'properties' && path ? [...path, part] : undefined, depth + 1);
        }
      } else if (schemas.has(key)) {
        for (const value of Array.isArray(nested) ? nested : [nested]) visit(value, undefined, depth + 1);
      }
    }
  }
  visit(schema, [], 0);

  return (args: unknown) => {
    const headers: Record<string, string> = {};
    fields: for (const field of fields) {
      let value = args;
      for (const key of field.path) {
        if (!object(value) || !Object.hasOwn(value, key)) continue fields;
        value = value[key];
      }
      if (field.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== field.type) {
        throw new Error('Invalid MCP header argument');
      }
      headers[field.name] = fieldValue(String(value));
    }
    return headers;
  };
}
