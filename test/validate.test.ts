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

test('numeric exclusive bounds work alongside inclusive constraints and reject legacy booleans', () => {
  const range = { type: 'number', minimum: 0, maximum: 20, exclusiveMinimum: 1, exclusiveMaximum: 2 };
  assert.equal(validateJsonSchema(range, 1.5), null);
  assert.match(validateJsonSchema(range, 1)!, /> 1/);
  assert.match(validateJsonSchema(range, 2)!, /< 2/);
  assert.match(validateJsonSchema({ exclusiveMinimum: true, minimum: 1 }, 2)!, /invalid exclusiveMinimum/);
  assert.match(validateJsonSchema({ exclusiveMaximum: false }, 1)!, /invalid exclusiveMaximum/);
});

test('const compares nested JSON structurally, including falsy values', () => {
  for (const value of [null, false, 0, '']) {
    assert.equal(validateJsonSchema({ const: value }, value), null);
    assert.match(validateJsonSchema({ const: value }, 'other')!, /const/);
  }
  const object = { const: { label: 'box', contents: [4, 5] } };
  assert.equal(validateJsonSchema(object, { contents: [4, 5], label: 'box' }), null);
  assert.match(validateJsonSchema(object, { contents: [5, 4], label: 'box' })!, /const/);
});

test('patterns use Unicode, unanchored matching and retain nested error paths', () => {
  assert.equal(validateJsonSchema({ pattern: '[A-Z]{2}\\d+' }, 'sku:AB123'), null);
  assert.equal(validateJsonSchema({ pattern: '^.$', maxLength: 1 }, '🍞'), null);
  assert.match(validateJsonSchema({ items: { pattern: '^SKU-' } }, ['SKU-1', '1'])!, /\$\[1\].*pattern/);
  assert.match(validateJsonSchema({ pattern: '[' }, 'abc')!, /invalid pattern/);
  assert.match(validateJsonSchema({ pattern: '.*' }, 'a'.repeat(4097))!, /length limit/);
});

test('bounded pattern evaluation preserves ordinary alternatives, ranges and Unicode syntax', () => {
  const patterns = [
    /^SKU-[A-Z]{2,4}\d+$/u, /^v\d+\.?\d*\.?\d*$/u, /^\p{Letter}{2,}\s+\p{Number}+$/u,
    /(?:^|:)(red|blue)(-small)?$/u, /\bSKU\b/u, /\Bred\B/u, /(?:foo|bar)?/u,
    /^(a|a?b|cd)?z$/u, /a*?a{0,3}?b+?/u, /[^\]\n]+$/u, /^a{0}b$/u,
    /^(\d+[.])?\d+$/u, /^.$/u, /^\uD83C\uDF5E$/u, /\u{1F35E}/u, /a|/u,
    /^\$\[\+\]\*\?$/u, /^[+*?]+$/u, /^(?:\x41|Z)$/u,
  ];
  for (const pattern of patterns) {
    for (const item of [
      '', 'A', 'a', 'b', 'z', 'abz', 'cdz', 'az', 'aaab', 'SKU-AB123', 'v3.3.0', 'v4', 'SKU',
      'bread 4', 'Crème 42', '202.4', '東京 3', 'box:red-small', 'blue', 'predate', '🍞', '\n', '$[+]*?', '***',
    ]) {
      assert.equal(validateJsonSchema({ pattern: pattern.source }, item) === null, pattern.test(item),
        JSON.stringify({ pattern: pattern.source, item }));
    }
  }
});

test('pattern work is shared across the validation, including branches, and excessive work fails closed', () => {
  const item = { pattern: '^' + 'a'.repeat(500) + '$' };
  assert.match(validateJsonSchema({ anyOf: [true, item, item] }, 'a'.repeat(4096))!, /pattern validation exceeds the work limit/);
  assert.match(validateJsonSchema({ pattern: 'a'.repeat(513) }, 'a')!, /oversized pattern/);
  for (const pattern of ['(?=b)b', '(?<=a)b', '(x)\\1', '(?i:abc)', '[a', 'ab{3,1}', '^+', 'a)))', 'a(b']) {
    assert.match(validateJsonSchema({ pattern }, 'abc')!, /custom validator/, pattern);
  }
});

test('quantified groups require a custom validator even in ordinary slug and alternative patterns', () => {
  for (const [pattern, value] of [
    ['^(?:[a-z0-9]+-)*[a-z0-9]+$', 'fresh-bread'],
    ['^(foo|bar)+$', 'foobar'],
    ['^(foo|bar){2}$', 'barfoo'],
  ]) {
    assert.match(validateJsonSchema({ pattern }, value)!, /unsupported pattern.*quantified group.*custom validator/);
  }
  assert.equal(validateJsonSchema({ pattern: '^(foo|bar)$' }, 'foo'), null);
});

test('common string formats accept useful values and reject malformed ones', () => {
  const cases = [
    ['email', 'sam+beta@shop.example', 'sam..k@shop.example'],
    ['hostname', 'shop.example', '-shop.example'],
    ['uri', 'urn:example:book', 'relative/path'],
    ['uri-reference', '/catalog?sku=12', 'bad path'],
    ['url', 'https://shop.example/catalog', 'urn:example:book'],
    ['uuid', 'e17b3010-550f-4b54-8f6e-a0ced3e49b11', 'missing'],
    ['date', '2024-02-29', '2025-02-29'],
    ['time', '12:34:56.789+02:30', '24:15:00Z'],
    ['date-time', '2025-10-01T12:34:56Z', '2025-02-30T12:34:56Z'],
    ['ipv4', '192.0.2.1', '192.0.2.256'],
    ['ipv6', '2001:db8::1', '2001::db8::1'],
  ];
  for (const [format, valid, invalid] of cases) {
    for (const strictFormats of [false, true]) {
      assert.equal(validateJsonSchema({ format }, valid, '$', { strictFormats }), null, format);
      assert.match(validateJsonSchema({ format }, invalid, '$', { strictFormats })!, /invalid .* format/, format);
    }
  }
  assert.equal(validateJsonSchema({ type: ['string', 'null'], format: 'email' }, null), null);
});

test('unknown formats annotate strings by default without disabling other constraints', () => {
  const field = { type: 'string', format: 'store-id', minLength: 3, pattern: '^AG-' };
  assert.equal(validateJsonSchema(field, 'AG-1'), null);
  assert.equal(validateJsonSchema(field, 'AG-1', '$', { strictFormats: false }), null);
  assert.match(validateJsonSchema(field, 'A', 'store')!, /^store: must be at least/);
  assert.match(validateJsonSchema(field, 'other')!, /pattern/);
  assert.match(validateJsonSchema(field, 1)!, /expected string/);
  assert.match(validateJsonSchema({ format: null as unknown as string }, 'abc')!, /format must be a string/);
  // An annotation does not distinguish branches that otherwise accept the same input.
  const alternatives = { oneOf: [{ type: 'string' }, { format: 'store-id' }] };
  assert.match(validateJsonSchema(alternatives, 'ok')!, /exactly one/);
});

test('strictFormats applies to nested strings and never treats a schema error as a branch mismatch', () => {
  const options = { strictFormats: true };
  const ref = { $defs: { id: { format: 'store-id' } }, items: { $ref: '#/$defs/id' } };
  assert.match(validateJsonSchema(ref, ['abc'], 'stores', options)!, /^stores: unsupported string format "store-id"/);
  assert.equal(validateJsonSchema(ref, ['abc']), null);
  for (const keyword of ['anyOf', 'oneOf']) {
    const shape = { [keyword]: [{ type: 'string' }, { format: 'store-id' }] };
    assert.match(validateJsonSchema(shape, 'abc', '$', options)!, /unsupported string format/);
  }
  assert.equal(validateJsonSchema({ type: 'integer', format: 'int32' }, 32, '$', options), null);
  assert.equal(validateJsonSchema({ format: 'password' }, 'abc', '$', options), null);
  assert.match(validateJsonSchema({ format: 'byte' }, 'bad', '$', options)!, /invalid byte/);
});

test('allOf, anyOf, and oneOf respect overlapping branches and siblings', () => {
  const alternatives = [{ type: 'integer' }, { type: 'number' }];
  assert.equal(validateJsonSchema({ anyOf: alternatives }, 2), null);
  assert.match(validateJsonSchema({ oneOf: alternatives }, 2)!, /oneOf/);
  assert.equal(validateJsonSchema({ oneOf: alternatives }, 2.5), null);
  assert.match(validateJsonSchema({ anyOf: alternatives }, 'two')!, /anyOf/);
  const range = { allOf: [{ minimum: 1 }, { maximum: 5 }], type: 'integer' };
  assert.equal(validateJsonSchema(range, 4), null);
  assert.match(validateJsonSchema(range, 6)!, /allOf/);
  assert.match(validateJsonSchema(range, 2.5)!, /integer/);
  assert.equal(validateJsonSchema({ oneOf: [true, false] }, 'ok'), null);
});

test('readonly schemas accept boolean property, item and composition schemas', () => {
  const frozen = {
    type: 'object',
    required: ['tags'],
    properties: {
      extra: true, forbidden: false, tags: { type: 'array', items: false },
      mode: { type: ['string', 'null'], enum: ['fast', null] },
    },
    allOf: [true, { oneOf: [false, { anyOf: [true, false] }] }],
  } as const;
  assert.equal(validateJsonSchema(frozen, { tags: [], extra: 1, mode: null }), null);
  assert.match(validateJsonSchema(frozen, { tags: [0] })!, /tags\[0\]/);
  assert.match(validateJsonSchema(frozen, { tags: [], forbidden: null })!, /forbidden/);
  assert.equal(validateJsonSchema({ items: true }, [1, false, null]), null);
});

test('uniqueItems compares JSON structurally and false allows duplicates', () => {
  const pair = [{ a: 'a', b: [1, 2] }, { b: [1, 2], a: 'a' }];
  assert.equal(validateJsonSchema({ uniqueItems: false }, pair), null);
  assert.match(validateJsonSchema({ uniqueItems: true }, pair)!, /\[1\].*uniqueItems/);
  assert.match(validateJsonSchema({ uniqueItems: true }, [0, -0])!, /uniqueItems/);
  assert.equal(validateJsonSchema({ uniqueItems: true }, [1, '1', null, false, [1, 2], [2, 1]]), null);
  assert.equal(validateJsonSchema({ uniqueItems: true }, Array.from({ length: 1000 }, (_, i) => ({ i }))), null);
});

test('OpenAPI password is a hint and byte accepts canonical standard base64', () => {
  const secret = { type: 'string', format: 'password', minLength: 3 };
  assert.equal(validateJsonSchema(secret, 'abc'), null);
  assert.match(validateJsonSchema(secret, 'a')!, /at least/);
  for (const value of ['', 'Zg==', 'Zm8=', 'Zm9v', '/+8=']) {
    assert.equal(validateJsonSchema({ format: 'byte' }, value), null);
  }
  for (const value of ['Zg', 'Zg=x', 'Zh==', 'Zm9=', '_-8=', 'not base64']) {
    assert.match(validateJsonSchema({ format: 'byte' }, value)!, /byte/);
  }
});

test('a branch with an incompatible type cannot match regardless of other assertions', () => {
  const branches = [{ type: 'string' }, { type: 'object', patternProperties: {} }];
  assert.equal(validateJsonSchema({ oneOf: branches }, 'abc'), null);
  assert.equal(validateJsonSchema({ anyOf: branches }, 'abc'), null);
  assert.match(validateJsonSchema({ oneOf: branches }, {})!, /patternProperties/);
  assert.match(validateJsonSchema({ anyOf: [true, branches[1]] }, {})!, /patternProperties/);
  assert.match(validateJsonSchema({ type: ['string', 'unknown'] }, 'abc')!, /unsupported type/);
});

test('local references support escaped JSON Pointers, reuse, sibling constraints and recursion', () => {
  const packet = {
    $defs: { 'tag/~ item': { type: 'string', minLength: 2 } },
    items: { $ref: '#/$defs/tag~1~0%20item', maxLength: 4 },
  };
  assert.equal(validateJsonSchema(packet, ['ok', 'fine']), null);
  assert.match(validateJsonSchema(packet, ['ok', 'a'])!, /\$\[1\]/);
  assert.match(validateJsonSchema(packet, ['longer'])!, /at most/);
  const node = { type: 'object', required: ['id'], properties: { child: { $ref: '#' } } };
  assert.equal(validateJsonSchema(node, { id: 1, child: { id: 2 } }), null);
  assert.match(validateJsonSchema(node, { id: 1, child: {} })!, /child.id/);
});

test('configuration errors inside alternatives cannot count as ordinary mismatches', () => {
  for (const bad of [
    { $ref: '#/definitions/missing' }, { $ref: 'https://example.invalid/external' },
    { $ref: '#/%' }, { $ref: '#/toString' }, { $ref: '#' }, { pattern: '[' },
    { patternProperties: {} }, { oneOf: [] },
  ]) {
    assert.match(validateJsonSchema({ oneOf: [{ type: 'string' }, bad] }, 'ok')!, /custom validator/);
  }
  assert.match(validateJsonSchema({ allOf: Array(50_001).fill(true) }, 'ok')!, /work limit/);
});
