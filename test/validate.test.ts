import test from 'node:test';
import assert from 'node:assert/strict';
import { validateJsonSchema } from '../src/validate.ts';

const schema = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    qty: { type: 'integer', minimum: 1 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    mode: { enum: ['fast', 'thorough'] },
  },
  required: ['query'],
};

test('valid values pass', () => {
  assert.equal(validateJsonSchema(schema, { query: 'salt', qty: 2, tags: ['a'], mode: 'fast' }), null);
});

test('a missing required field is reported by name', () => {
  assert.match(validateJsonSchema(schema, {})!, /query/);
});

test('a wrong type is reported with the path', () => {
  assert.ok(validateJsonSchema(schema, { query: 7 })!.includes('$.query'));
});

test('nested items and enums are checked', () => {
  assert.match(validateJsonSchema(schema, { query: 'x', tags: ['a', 2] })!, /tags/);
  assert.match(validateJsonSchema(schema, { query: 'x', mode: 'warp' })!, /mode/);
});

test('minimum, maximum and integer constraints are checked', () => {
  assert.match(validateJsonSchema(schema, { query: 'x', qty: 0 })!, /qty/);
  assert.match(validateJsonSchema(schema, { query: 'x', qty: 1.5 })!, /qty/);
  assert.match(validateJsonSchema(schema, { query: 'x', tags: ['a', 'b', 'c', 'd'] })!, /tags/);
});
