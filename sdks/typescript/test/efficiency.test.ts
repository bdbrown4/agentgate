import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeToolResult } from '../src/efficiency.ts';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const image = 'https://images.example/loaf.jpg?token=customer-secret';
const text = (value: string) => ({ type: 'text', text: value });

test('uses UTF-8 bytes for compact JSON and labels the four-byte token estimate', () => {
  for (const value of [
    '🥖', 'ß', '\ud800', -0, true, false, 1e-7, 0.75, null, [], {},
    { 'café 🐣': ['quoted "text"', 'line\nbreak', '1\\2', null, { nested: [{}, 1] }] },
    JSON.parse('{"__proto__":"data","constructor":"shop","toString":"product"}'),
  ]) {
    const report = analyzeToolResult(value);
    assert.equal(report.bytes, bytes(value));
    assert.equal(report.estimatedTokens, Math.ceil(bytes(value) / 4));
    assert.equal(report.overBudget, false);
    assert.ok(!Object.hasOwn(report, 'maxBytes'));
    assert.deepEqual(report.recommendations, []);
  }
});

test('reports an inclusive byte budget without truncating or mutating data', () => {
  const fixture = Object.freeze({ title: 'Sourdough', cost: 2000 });
  const maxBytes = bytes(fixture);
  assert.equal(analyzeToolResult(fixture, { maxBytes }).overBudget, false);
  const report = analyzeToolResult(fixture, { maxBytes: maxBytes - 1 });
  assert.equal(report.maxBytes, maxBytes - 1);
  assert.equal(report.bytes, maxBytes);
  assert.equal(report.overBudget, true);
  assert.match(report.recommendations.join(' '), /budget/);
  assert.equal(analyzeToolResult(null, { maxBytes: 0 }).overBudget, true);
  for (const bad of [NaN, -1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => analyzeToolResult(null, { maxBytes: bad }), RangeError);
  }
});

test('structured mirrors count towards bytes, never as extra repeated data', () => {
  const original = { quote: { items: [{ id: 'bread', img: image, sliced: true }], total: 1000 } };
  const copy = { quote: { total: 1000, items: [{ sliced: true, img: image, id: 'bread' }] } };
  const result = {
    structuredContent: original,
    content: [text('{prose}'), text(JSON.stringify(copy, null, 2))],
  };
  for (const input of [result, { jsonrpc: '2.0', id: 9, result }]) {
    const report = analyzeToolResult(input);
    assert.equal(report.bytes, bytes(input));
    assert.equal(report.textMirror, true);
    assert.equal(report.repeatedObjects, 0);
    assert.equal(report.repeatedImageUrls, 0);
    assert.match(report.recommendations.join(' '), /compatibility/);
    assert.doesNotMatch(JSON.stringify(report), /https:|customer-secret|bread|sliced/);
  }
});

test('text must actually mirror the structured result and only eight candidate blocks are parsed', () => {
  const structuredContent = { ids: ['one', 'two'] };
  const mirror = text(JSON.stringify(structuredContent));
  const prose = text('Answer: 42');
  const other = text('{"ids":["two","one"]}');
  const check = (...content: unknown[]) => analyzeToolResult({ structuredContent, content }).textMirror;
  assert.equal(check(prose, other, { ...mirror, type: 'unrelated' }), false);
  assert.equal(check(...Array(40).fill(prose), ...Array(7).fill(other), mirror), true);
  assert.equal(check(...Array(8).fill(other), mirror), false);
  assert.equal(analyzeToolResult({ content: [mirror] }).textMirror, false);
});

test('equivalent lines compare by value regardless of key order, excluding nested repeats', () => {
  const line = { sku: 'loaf', qty: 1, attributes: { sliced: true, photoUrl: image } };
  const copy = { attributes: { photoUrl: image, sliced: true }, qty: 1, sku: 'loaf' };
  const value = { items: [line], groups: [{ lines: [copy, line] }] };
  const { repeatedObjects, repeatedImageUrls, recommendations } = analyzeToolResult(value);
  assert.equal(repeatedObjects, 2);
  assert.equal(repeatedImageUrls, 2);
  assert.match(recommendations.join(' '), /repeated record/);
  assert.match(recommendations.join(' '), /image URLs/);
  assert.deepEqual(analyzeToolResult(value), analyzeToolResult(structuredClone(value)));
});

test('similar records with different fields, types or ordering are not duplicates', () => {
  const items = [
    { id: 'loaf', sliced: true }, { id: 'loaf', sliced: false },
    { id: 1 }, { id: '1' }, { id: [1, 2] }, { id: [2, 1] }, { id: '[1,2]' },
    { 'id:1,qty': 2 }, { id: 1, qty: 2 },
  ];
  assert.equal(analyzeToolResult(items).repeatedObjects, 0);
});

test('counts repeated image URLs independent of duplicate records without echoing any data', () => {
  const cdn = 'https://images.example/resize?file=customer-secret';
  const product = 'https://shop.example/p/1';
  const fixture = {
    'customer-secret': [{ id: 1, img: cdn, url: product }, { id: 2, image_url: cdn, url: product }],
    pictures: [image, image, '/img/1.webp', '/img/1.webp'],
    images: [{ src: cdn }, { url: cdn }],
  };
  const report = analyzeToolResult(fixture);
  assert.equal(report.repeatedImageUrls, 5);
  assert.equal(report.repeatedObjects, 0);
  assert.doesNotMatch(JSON.stringify(report), /\.example|customer-secret|\.webp/);
});

test('invalid JSON data and cycles fail without leaking values or executing accessors or toJSON', () => {
  let calls = 0;
  const method = () => { calls++; throw new Error('secret details'); };
  const cycle: Record<string, unknown> = {};
  cycle.loop = cycle;
  const bad = [
    undefined, Symbol('secret'), Infinity, NaN, 2n, method, { toJSON: method },
    { get secret() { return method(); } }, { invalid: undefined }, new Date(0), new Map(), Array(1), cycle,
  ];
  for (const value of bad) {
    assert.throws(() => analyzeToolResult(value), (err: unknown) =>
      err instanceof TypeError && /JSON/.test(err.message) && !err.message.includes('secret'));
  }
  assert.equal(calls, 0);
});

test('caps depth, value count, compact bytes and expansion of shared references', () => {
  let nested: unknown = null;
  for (let i = 0; i < 64; i++) nested = [nested];
  assert.doesNotThrow(() => analyzeToolResult(nested));
  assert.throws(() => analyzeToolResult([nested]), RangeError);
  assert.throws(() => analyzeToolResult(Array(100_000).fill(null)), RangeError);
  assert.throws(() => analyzeToolResult('é'.repeat(2 * 1024 * 1024)), RangeError);
  assert.throws(() => analyzeToolResult('x'.repeat(4 * 1024 * 1024 + 1)), RangeError);
  let expanded: unknown = 'x'.repeat(1024);
  for (let i = 0; i < 40; i++) expanded = [expanded, expanded];
  assert.throws(() => analyzeToolResult(expanded), RangeError);
});
