import type { DoctorCheck } from './doctor.ts';
import { compactGuidance, isRecord } from './doctor-tools.ts';

// Some hosts prefix tools with a namespace. Keep safe names useful for
// --expect-tools and flag the portability issue separately from duplicates.
export const stdioToolName = /^[A-Za-z0-9_.-][A-Za-z0-9_.:/-]{0,127}$/;
const hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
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
function schemaIssue(schema: unknown, budget: { left: number }, depth = 0): string | undefined {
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

function summary(issues: string[]): string {
  return issues.slice(0, 5).join(', ') + (issues.length > 5 ? ' +' + (issues.length - 5) + ' more' : '');
}

/** Inspect one complete, paginated listing. Only validated tool names leave this function. */
export function checkStdioTools(raw: unknown[], expected: string[], instructions?: unknown, modern = false): {
  checks: DoctorCheck[]; listed: string[];
} {
  if (raw.length > 4096) return {
    checks: [{ id: 'mcp.tools-list', title: 'MCP tools/list', status: 'fail', observed: 'More than 4096 tools' }],
    listed: [],
  };
  const tools = new Map<string, Record<string, unknown>>();
  const names: string[] = [], schemas: string[] = [], text: string[] = [], annotations: string[] = [];
  const nonportable: string[] = [], missing: string[] = [], conflicts: string[] = [];
  let readOnly = 0, otherHints = 0, defaults = 0;
  const budget = { left: 100_000 };
  for (const [index, tool] of raw.entries()) {
    if (!isRecord(tool) || typeof tool.name !== 'string' || !stdioToolName.test(tool.name)) {
      names.push('invalid tools[' + index + '].name');
      continue;
    }
    const name = tool.name;
    if (tools.has(name)) {
      names.push('duplicate ' + name);
      continue;
    }
    tools.set(name, tool);
    if (name.includes(':') || name.includes('/')) nonportable.push(name + ' may be incompatible with some clients');
    if (tool.title !== undefined && typeof tool.title !== 'string') text.push(name + '.title');
    if (tool.description !== undefined && typeof tool.description !== 'string') text.push(name + '.description');
    else if (!tool.description?.trim()) missing.push(name + ' lacks a description');

    for (const field of ['inputSchema', 'outputSchema']) {
      if ((field === 'outputSchema' && tool[field] === undefined) || budget.left < 0) continue;
      // The 2026 wire format allows non-object results such as a list of rows.
      const schema = tool[field];
      const objectOnly = field === 'inputSchema' || !modern;
      const issue = objectOnly && isRecord(schema) && schema.type !== 'object'
        ? 'requires type "object"' : schemaIssue(schema, budget);
      if (issue) schemas.push(name + '.' + field + ' ' + issue);
    }

    const a = tool.annotations;
    if (a !== undefined && !isRecord(a)) {
      annotations.push(name + '.annotations');
    } else {
      if (a?.title !== undefined && typeof a.title !== 'string') annotations.push(name + '.annotations.title');
      for (const key of hints) {
        if (a?.[key] !== undefined && typeof a[key] !== 'boolean') annotations.push(name + '.annotations.' + key);
      }
      // Hints are optional. Count only explicit claims when looking for conflicts.
      if (a?.readOnlyHint === true) {
        readOnly++;
        if (a.destructiveHint === true) conflicts.push(name + ' has conflicting hints');
      } else if (a && hints.some(key => Object.hasOwn(a, key))) otherHints++;
      else defaults++;
    }
  }
  const listed = [...tools.keys()];
  const checks: DoctorCheck[] = [];
  function check(id: string, title: string, pass: string, remediation: string, errors: string[], warnings: string[] = []) {
    const status = errors.length ? 'fail' : warnings.length ? 'warn' : 'pass';
    checks.push({ id: 'mcp.' + id, title, status, ...(status === 'pass'
      ? { observed: pass } : { observed: summary(errors.length ? errors : warnings), remediation }) });
  }
  check('tools-list', 'MCP tools/list', listed.length + ' tool(s) listed',
    'Use unique names with 1–128 ASCII letters, digits, dots, underscores or hyphens.', names, nonportable);
  if (listed.length) {
    check('schemas', 'Tool schema structure', 'Checked ' + listed.length + ' tool(s)',
      'Use type "object" for inputs and pre-2026 outputs. Check nested schema keyword types.', schemas);
    check('descriptions', 'Tool titles and descriptions', 'Every tool has a description',
      'Use text for titles and describe each tool in a nonempty string.', text, missing);
    check('annotations', 'Tool annotations',
      readOnly + ' marked read-only, ' + otherHints + ' with other hints, ' + defaults + ' using MCP defaults',
      'Use a text title and boolean hints. Avoid declaring both readOnlyHint and destructiveHint true.',
      annotations, conflicts);
    const compact = compactGuidance(tools, instructions);
    if (compact) check('compact-guidance', 'Compact responses are explained to agents',
      'Compact guidance found for ' + compact.count + ' tool(s)',
      'Explain compact response mode in the tool description or server instructions.', [],
      compact.missing ? ['Missing compact guidance for ' + compact.missing] : []);
  }
  if (expected.length) {
    check('expected-tools', 'Expected tools are listed', 'All present',
      'Check the server configuration and tool visibility.',
      expected.filter(name => !tools.has(name)).map(name => stdioToolName.test(name) ? 'missing ' + name : 'invalid expected name'));
  }
  return { checks, listed };
}
