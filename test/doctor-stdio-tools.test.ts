import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStdioTools } from '../src/doctor-stdio-tools.ts';

const tool = {
  name: 'search.docs-v2',
  description: 'Find a document.',
  inputSchema: { type: 'object' },
  annotations: { title: 'Find', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
function status(id: string, ...args: Parameters<typeof checkStdioTools>) {
  return checkStdioTools(...args).checks.find(c => c.id === 'mcp.' + id)?.status;
}

test('one complete listing returns names only, checks expectations and preserves normal optional fields', () => {
  const report = checkStdioTools([tool], [tool.name]);
  assert.deepEqual(report.listed, [tool.name]);
  assert.ok(report.checks.every(c => c.status === 'pass'));
  assert.equal(status('expected-tools', [tool], ['other']), 'fail');
  assert.equal(status('tools-list', [], []), 'pass');
  assert.equal(status('expected-tools', [], ['other']), 'fail');
  assert.equal(status('tools-list', [tool, tool], []), 'fail');
  assert.deepEqual(checkStdioTools([tool, tool], []).listed, [tool.name]);
  assert.equal(status('tools-list', [null, {}, { name: '' }], []), 'fail');
  assert.deepEqual(checkStdioTools([{ ...tool, name: 'vendor:docs/search' }], ['vendor:docs/search']).listed,
    ['vendor:docs/search']);
});

test('omitted hints use defaults, including title-only annotations and empty objects', () => {
  const raw = [undefined, {}, { title: 'Label' }, { openWorldHint: false }, { readOnlyHint: false }, tool.annotations]
    .map((annotations, i) => ({ ...tool, name: 'tool' + i, annotations }));
  const check = checkStdioTools(raw, []).checks.find(c => c.id === 'mcp.annotations');
  assert.equal(check?.status, 'pass');
  assert.equal(check.observed, '1 marked read-only, 2 with other hints, 3 using MCP defaults');
  assert.equal(check.remediation, undefined);
});

test('missing descriptions and conflicting hints warn, malformed fields fail', () => {
  const bare = [{ name: 'open', inputSchema: tool.inputSchema }];
  assert.equal(status('descriptions', bare, []), 'warn');
  assert.equal(status('annotations', bare, []), 'pass');
  const conflict = { ...tool, annotations: { readOnlyHint: true, destructiveHint: true } };
  const check = checkStdioTools([...bare, conflict], []).checks.find(c => c.id === 'mcp.annotations');
  assert.equal(check?.status, 'warn');
  assert.equal(check.observed, tool.name + ' has conflicting hints');
  for (const key of Object.keys(tool.annotations)) {
    const annotations = { [key]: key === 'title' ? false : 'yes' };
    assert.equal(status('annotations', [{ ...tool, annotations }], []), 'fail', key);
  }
  assert.equal(status('annotations', [{ ...tool, annotations: [] }], []), 'fail');
  assert.equal(status('descriptions', [{ ...tool, title: null }], []), 'fail');
  assert.equal(status('descriptions', [{ ...tool, description: ['bad'] }], []), 'fail');
});

test('schema checks distinguish object inputs from 2026 outputs and lint nested schema shapes', () => {
  for (const schema of [{ type: 'array', items: { type: 'string' } }, { oneOf: [true, { type: 'number' }] }]) {
    assert.equal(status('schemas', [{ ...tool, outputSchema: schema }], []), 'fail');
    assert.equal(status('schemas', [{ ...tool, outputSchema: schema }], [], undefined, true), 'pass');
    assert.equal(status('schemas', [{ ...tool, inputSchema: schema }], [], undefined, true), 'fail');
  }
  for (const inputSchema of [undefined, false, [], {}, { type: 'integer' }]) {
    assert.equal(status('schemas', [{ ...tool, inputSchema }], []), 'fail');
  }
  for (const field of [
    { properties: [] }, { required: 'x' }, { required: [3] }, { required: ['x', 'x'] },
    { properties: { x: 'string' } }, { properties: { x: { type: ['integer', 'integer'] } } },
    { oneOf: [] }, { anyOf: {} }, { allOf: [{ type: 'unknown' }] }, { enum: 'x' },
    { additionalProperties: 1 }, { $ref: [] }, { $defs: { first: { items: { type: [] } } } },
    { minimum: '5' }, { minItems: -1 }, { uniqueItems: 1 }, { required: ['x'], additionalProperties: false },
  ]) {
    const schema = { type: 'object', ...field };
    assert.equal(status('schemas', [{ ...tool, inputSchema: schema }], []), 'fail');
    assert.equal(status('schemas', [{ ...tool, outputSchema: schema }], [], undefined, true), 'fail');
  }
});

test('schema data is inert, including reference targets, patterns, literal objects and property names', () => {
  const inputSchema = {
    type: 'object', properties: {
      required: { type: ['null', 'string'], pattern: '(' },
      nested: { $ref: 'https://invalid.example/never-fetch' },
      value: { const: { type: 42 }, default: { required: 'x' }, enum: [{ $ref: false }] },
    }, additionalProperties: false, required: ['required'], $defs: { id: true },
  };
  assert.equal(status('schemas', [{ ...tool, inputSchema }], []), 'pass');
  assert.equal(status('schemas', [{ ...tool, inputSchema: { type: 'object', required: ['other'] } }], []), 'pass');
});

test('tool and instruction guidance reuse the existing compact check', () => {
  const inputSchema = { type: 'object', properties: { responseMode: { enum: ['compact', 'full'] } } };
  const tools = [{ ...tool, inputSchema }];
  assert.equal(status('compact-guidance', tools, []), 'warn');
  assert.equal(status('compact-guidance', tools, [], 'Prefer compact mode.'), 'pass');
});

test('reports omit arbitrary server text, schema paths and unsafe names', () => {
  const secret = 'sensitive-marker';
  const dirty = secret + '\x1b[2J';
  const raw = [
    { ...tool, name: dirty },
    { ...tool, name: 'x\n' + secret },
    { ...tool, name: 'x'.repeat(129) },
    { ...tool, description: dirty, title: dirty, annotations: { title: dirty, readOnlyHint: dirty },
      inputSchema: { type: 'object', properties: { [secret]: { pattern: [dirty] } } } },
  ];
  const report = checkStdioTools(raw, [dirty], dirty);
  assert.deepEqual(report.listed, [tool.name]);
  assert.ok(!JSON.stringify(report).includes(secret));
  assert.equal(status('tools-list', raw, []), 'fail');
});

test('malformed or excessive catalogs have bounded findings and inspection work', () => {
  let nested: object = { type: 'object' };
  for (let i = 0; i < 10_000; i++) nested = { type: 'object', additionalProperties: nested };
  assert.equal(status('schemas', [{ ...tool, inputSchema: nested }], []), 'fail');
  const wide = { type: 'object', allOf: Array(100_001).fill(true) };
  assert.equal(status('schemas', [{ ...tool, inputSchema: wide }], []), 'fail');
  assert.equal(status('tools-list', Array(4097).fill(tool), []), 'fail');
  assert.ok(JSON.stringify(checkStdioTools(Array(4096).fill(null), [])).length < 1024);
});
