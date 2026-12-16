import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { compileCompactSchema } from '../src/compact-schema.ts';
import { validateJsonSchema, type JsonSchema } from '../src/validate.ts';

const photo = Object.freeze({ type: 'string', 'x-agentgate-compact': 'omit' });

test('compact projection is opt-in and ignores annotations in literal data', () => {
  const literal = { 'x-agentgate-compact': 'omit' };
  assert.equal(compileCompactSchema({
    type: 'object',
    properties: {
      optional: { type: 'string' }, 'x-agentgate-compact': { type: 'string' },
      record: { enum: [literal] }, nested: { const: literal }, ref: { $ref: '#/$defs/fallback' },
    },
    $defs: { fallback: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
    examples: [literal], example: literal, default: literal,
  }), undefined);
});

test('required and optional fields are omitted only by explicit request', () => {
  const properties = Object.freeze({
    id: { type: 'string', minLength: 1 }, photo, details: { 'x-agentgate-compact': 'omit' as const },
    discount: { type: 'integer' }, isAvailable: { type: 'boolean' },
  });
  const value = Object.freeze({ id: 'A', photo: 'image.jpg', details: 'long text', discount: 0, isAvailable: false });
  const schema = Object.freeze({
    type: 'object', properties, required: Object.freeze(['id', 'photo']), additionalProperties: false,
    examples: [value], example: value, default: value, description: 'Public product',
  });
  const plan = compileCompactSchema(schema)!;
  assert.deepEqual(plan.schema, {
    type: 'object', properties: { id: properties.id, discount: properties.discount, isAvailable: properties.isAvailable },
    required: ['id'], additionalProperties: false, description: 'Public product',
  });
  const result = plan.project(value);
  assert.deepEqual(result, { id: 'A', discount: 0, isAvailable: false });
  assert.equal(validateJsonSchema(schema, value), null);
  assert.match(validateJsonSchema(schema, result)!, /photo/);
  assert.equal(validateJsonSchema(plan.schema, result), null);
  assert.match(validateJsonSchema(plan.schema, value)!, /photo/);
  assert.match(validateJsonSchema(plan.schema, { ...result, id: '' })!, /id/);
  assert.equal(value.photo, 'image.jpg');
  assert.equal(schema.examples[0], value);
  assert.deepEqual(plan.project({ id: 'B', photo: 'B.jpg' }), { id: 'B' });
});

test('open compact schemas exclude omitted keys while accepting unrelated extensions', () => {
  const Ajv2020 = createRequire(import.meta.url)('ajv/dist/2020');
  const ajv = new Ajv2020({ strict: true });
  for (const extras of [{}, { additionalProperties: true }, { additionalProperties: { type: 'integer' } }]) {
    const plan = compileCompactSchema({
      type: 'object', properties: { title: { type: 'string' }, image: photo, second: photo },
      required: ['title', 'image', 'second'], ...extras,
    })!;
    const advertised = { type: 'object', anyOf: [plan.full, plan.schema] };
    const accepts = ajv.compile(advertised);
    const full = { title: 'Bread', image: 'one.jpg', second: 'two.jpg', extra: 42 };
    const compact = plan.project(full);
    assert.deepEqual(compact, { title: 'Bread', extra: 42 });
    for (const valid of [full, compact]) {
      assert.equal(accepts(valid), true);
      assert.equal(validateJsonSchema(advertised, valid), null);
    }
    for (const invalid of [{ ...compact, image: 123 }, { ...compact, image: 'one.jpg' }]) {
      assert.equal(accepts(invalid), false);
      assert.notEqual(validateJsonSchema(advertised, invalid), null);
    }
    if (typeof extras.additionalProperties === 'object') {
      const badExtra = { ...compact, extra: 'wrong type' };
      assert.equal(accepts(badExtra), false);
      assert.notEqual(validateJsonSchema(advertised, badExtra), null);
    }
  }
});

test('nested projections preserve array order and length, nulls, open extensions and absent fields', () => {
  const row = {
    type: ['object', 'null'], properties: { id: { type: 'string' }, photo },
    required: ['id', 'photo'], additionalProperties: false,
  };
  const rows = { type: ['array', 'null'], items: row, uniqueItems: true, minItems: 1, maxItems: 4 };
  const schema = {
    type: 'object', properties: {
      primary: row, missing: row, extras: { type: 'object', properties: { rows } },
      snapshot: { type: 'array', items: rows }, empty: rows,
    },
  };
  const plan = compileCompactSchema(schema)!;
  const a = Object.freeze({ id: 'A', photo: 'A.jpg' });
  const b = Object.freeze({ id: 'A', photo: 'B.jpg' });
  const lines = Object.freeze([a, null, b]);
  const full = Object.freeze({
    primary: a, extras: Object.freeze({ rows: lines }), snapshot: [lines, null], empty: null, opaque: 'keep me',
  });
  const compact = plan.project(full);
  const projected = [{ id: 'A' }, null, { id: 'A' }];
  assert.deepEqual(compact, {
    primary: { id: 'A' }, extras: { rows: projected }, snapshot: [projected, null], empty: null, opaque: 'keep me',
  });
  assert.equal(validateJsonSchema(schema, full), null);
  assert.equal(validateJsonSchema(plan.schema, compact), null);
  assert.match(validateJsonSchema(plan.schema, { empty: [] })!, /at least/);
  assert.match(validateJsonSchema(plan.schema, { empty: [null, null, null, null, null] })!, /at most/);
  assert.equal(rows.uniqueItems, true);
  assert.doesNotMatch(JSON.stringify(plan.schema), /photo|x-agentgate-compact/);
});

test('JSON property names are literal and projections never add inherited values', () => {
  const keys = JSON.parse('{"__proto__":{"x-agentgate-compact":"omit"},"constructor":{"type":"string"}}');
  const schema = { type: 'object', properties: {
    ...keys, 'a.b': { properties: { photo } }, toString: { properties: { photo } },
  } };
  const plan = compileCompactSchema(schema)!;
  const full = JSON.parse('{"__proto__":"omit","constructor":"keep","a.b":{"photo":"omit","a":true}}');
  const compact = plan.project(full);
  assert.deepEqual(compact, { constructor: 'keep', 'a.b': { a: true } });
  assert.ok(Object.hasOwn(full, '__proto__'));
  assert.equal(plan.schema.properties!['__proto__'], false);
  assert.equal(Object.hasOwn(compact, 'toString'), false);
});

test('both public shapes compile with strict Ajv, even under an omitted parent', () => {
  const Ajv2020 = createRequire(import.meta.url)('ajv/dist/2020');
  const literal = { 'x-agentgate-compact': 'omit' };
  const row = { type: 'object', properties: { id: { type: 'string' }, photo }, required: ['id', 'photo'] };
  const schema: JsonSchema = {
    type: 'object', additionalProperties: false, required: ['gallery', 'tag', 'main'],
    properties: {
      gallery: { type: 'array', items: row, 'x-agentgate-compact': 'omit' },
      main: row, tag: { const: literal, examples: [literal] },
    },
  };
  const plan = compileCompactSchema(schema)!;
  const full = { id: 'A', photo: 'A.jpg' };
  const data = { gallery: [full], tag: literal, main: full };
  const validate = new Ajv2020({ strict: true }).compile({ type: 'object', anyOf: [plan.full, plan.schema] });
  assert.equal(validate(data), true);
  assert.equal(validate(plan.project(data)), true);
  assert.equal(validate({ tag: literal, main: {} }), false);
  assert.deepEqual(plan.project(data), { tag: literal, main: { id: 'A' } });
  assert.deepEqual(plan.full.properties!.tag, { const: literal, examples: [literal] });
  assert.deepEqual(plan.schema.properties!.tag, plan.full.properties!.tag);
  assert.doesNotMatch(JSON.stringify(plan.full.properties!.gallery), /x-agentgate-compact/);
  assert.match(JSON.stringify(schema.properties!.gallery), /x-agentgate-compact/);
});

test('invalid marker values and ambiguous annotation placements are registration errors', () => {
  const marked = { type: 'object', properties: { photo } };
  for (const schema of [
    { type: 'object', 'x-agentgate-compact': 'omit' },
    { type: 'object', properties: { x: { 'x-agentgate-compact': true } } },
    { type: 'object', properties: { xs: { type: 'array', items: photo } } },
    { type: 'object', $defs: { record: marked } },
    { type: 'object', additionalProperties: marked },
    { type: 'object', anyOf: [marked] },
    { type: 'object', properties: { x: { ...marked, type: 'string' } } },
    { ...marked, required: ['photo'], oneOf: [{ required: ['photo'] }] },
    { ...marked, const: { photo: 'invalid fixture' } },
    { ...marked, minProperties: 1 },
    { ...marked, dependentRequired: { photo: ['id'] } },
    { ...marked, $id: 'https://shop.example/record' },
    { ...marked, $anchor: 'line' },
    { ...marked, properties: { photo, other: { $ref: '#/properties/photo' } } },
    { ...marked, properties: { drop: { ...photo, $ref: '#/$defs/image' } }, $defs: { image: { type: 'string' } } },
  ] as JsonSchema[]) {
    assert.throws(() => compileCompactSchema(schema), /x-agentgate-compact/, JSON.stringify(schema));
  }
});

test('unrelated unmarked choice fields keep their own constraints', () => {
  const status = { oneOf: [{ const: 'free' }, { const: 'paid' }] };
  const plan = compileCompactSchema({ type: 'object', properties: { status, photo } })!;
  assert.deepEqual(plan.schema.properties!.status, status);
  assert.match(validateJsonSchema(plan.schema, { status: 'invalid' })!, /status/);
});
