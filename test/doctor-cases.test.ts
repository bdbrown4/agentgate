import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type DoctorCase, matchDoctorCase, readDoctorCases } from '../src/doctor-cases.ts';

const search: DoctorCase = {
  tool: 'blog:posts/search',
  arguments: { query: 'café', limit: 1 },
  expect: { textIncludes: 'Found.' },
};
const success = { content: [{ type: 'text', text: 'OK. Found.' }] };
const invalid = { message: 'Invalid Doctor case file.' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'doctor cases '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'private-plan.json');
  return {
    dir, path,
    async read(data: string | Buffer) {
      await writeFile(path, data);
      return readDoctorCases(path);
    },
  };
}

test('accepts 1 to 20 cases in order, with literal arguments and a byte limit inclusive of whitespace', async t => {
  const { read } = await fixture(t);
  const cases = [search, ...Array.from({ length: 19 }, () => ({
    tool: 'x'.repeat(128), arguments: {}, expect: { structuredContent: { values: [0, false, null] } },
  }))];
  const data = JSON.stringify({ cases });
  const exact = data + ' '.repeat(65536 - Buffer.byteLength(data));
  assert.deepEqual(await read(exact), cases);
  await assert.rejects(read(exact + ' '), invalid);
  await assert.rejects(read(JSON.stringify({ cases: [...cases, search] })), invalid);
  assert.deepEqual(await read(JSON.stringify({ cases: [search] })), [search]);
});

test('rejects invalid files and ambiguous or unsafe JSON without exposing paths or values', async t => {
  const { read, dir, path } = await fixture(t);
  for (const file of [dir, path, '-', 'https://example.invalid/plan.json', '//example.invalid/share/plan.json']) {
    await assert.rejects(readDoctorCases(file), invalid);
  }
  const data = JSON.stringify({ cases: [search] });
  for (const raw of [
    '{"private-secret":', data.replace('"limit":1', '"limit":1e999'),
    data.replace('"limit":1', '"limit":1,"\\u006cimit":2'),
    data.replace('"limit":1', '"limit":' + '['.repeat(64) + '1' + ']'.repeat(64)),
    ...['__proto__', 'constructor', 'prototype'].map(key => data.replace('"limit":1', '"limit":[{"' + key + '":1}]')),
    Buffer.concat([Buffer.from(data.split('café')[0]), Buffer.from([255]), Buffer.from(data.split('café')[1])]),
  ]) await assert.rejects(read(raw), invalid);
});

test('rejects unsafe integers in nested arguments and expected results before any rounding can affect calls', async t => {
  const { read } = await fixture(t);
  const cases = [{
    ...search,
    arguments: { rows: [{ id: '9007199254740993', ratio: 0.25 }], min: Number.MIN_SAFE_INTEGER },
    expect: { structuredContent: { rows: [{ id: '-9007199254740993' }], max: Number.MAX_SAFE_INTEGER } },
  }];
  const data = JSON.stringify({ cases });
  assert.deepEqual(await read(data), cases);

  // Insert the original numeric literals so the test serialization cannot round them.
  for (const number of ['9007199254740992', '-9007199254740992', '9007199254740993', '-9007199254740993', '1e20']) {
    await assert.rejects(read(data.replace('"9007199254740993"', number)), invalid);
    await assert.rejects(read(data.replace('"-9007199254740993"', number)), invalid);
  }
});

test('validates every case and requires explicit arguments and nonempty literal expectations', async t => {
  const { read } = await fixture(t);
  for (const plan of [null, [], {}, { cases: [] }, { cases: search }, { cases: [search], other: true }]) {
    await assert.rejects(read(JSON.stringify(plan)), invalid);
  }
  for (const bad of [
    null, { extra: true }, { ...search, run: true },
    ...['', 'a b', 'a\n', '/prefix', 'x'.repeat(129), null].map(tool => ({ ...search, tool })),
    ...[undefined, null, [], 0].map(args => ({ ...search, arguments: args })),
    ...[undefined, null, {}, [], { textIncludes: '' }, { textIncludes: '   ' }, { textIncludes: 42 },
      { textIncludes: 'ok', other: 'secret' }, { structuredContent: {} }, { structuredContent: [] },
      { textIncludes: 'ok', structuredContent: null }].map(expect => ({ ...search, expect })),
  ]) await assert.rejects(read(JSON.stringify({ cases: [search, bad] })), invalid);
});

test('text must occur literally in one text block, never in metadata or across blocks', () => {
  assert.equal(matchDoctorCase(search, success), 'pass');
  assert.equal(matchDoctorCase(search, { content: [
    { type: 'image', data: 'AA==', mimeType: 'image/png' }, ...success.content,
  ] }), 'pass');
  for (const parts of [['Found?'], ['Fo', 'und.'], ['found.'], []]) {
    assert.equal(matchDoctorCase(search, {
      content: parts.map(text => ({ type: 'text', text })), _meta: { detail: 'Found.' },
    }), 'text mismatch');
  }
});

test('matches structured JSON exactly including array order, with both expectations applied when present', () => {
  const structuredContent = { count: 2, rows: [{ value: 1 }, { value: 2 }] };
  const both = { ...search, expect: { ...search.expect, structuredContent } };
  assert.equal(matchDoctorCase(both, { ...success, structuredContent: { rows: structuredContent.rows, count: 2 } }), 'pass');
  assert.equal(matchDoctorCase(both, { content: [], structuredContent }), 'text mismatch');
  assert.equal(matchDoctorCase({ ...search, expect: { structuredContent } }, { content: [], structuredContent }), 'pass');
  for (const actual of [undefined, {}, { ...structuredContent, count: '2' },
    { ...structuredContent, extra: true }, { count: 2, rows: [...structuredContent.rows].reverse() }]) {
    assert.equal(matchDoctorCase(both, { ...success, structuredContent: actual }), 'structured mismatch');
  }
});

test('a text assertion accepts non-object structured output only with the modern protocol', () => {
  const result = { ...success, structuredContent: [{ id: 3 }] };
  assert.equal(matchDoctorCase(search, result, false), 'invalid result');
  assert.equal(matchDoctorCase(search, result, true), 'pass');
  const check = { ...search, expect: { structuredContent: { id: 3 } } };
  assert.equal(matchDoctorCase(check, result, true), 'structured mismatch');
});

test('a tool error, a partial result or any malformed block prevents a matching response from passing', () => {
  assert.equal(matchDoctorCase(search, { ...success, isError: true }), 'tool error');
  assert.equal(matchDoctorCase(search, { ...success, resultType: 'complete', isError: false }), 'pass');
  for (const bad of [{}, { content: 'private' }, { ...success, isError: 'false' },
    { ...success, error: 'private' }, { ...success, resultType: 'input_required' }, { ...success, structuredContent: [] },
    ...[null, {}, { type: 'text', text: 0 }, { type: 'image' }, { type: 'unknown' }].map(part =>
      ({ content: [...success.content, part] }))]) {
    assert.equal(matchDoctorCase(search, bad), 'invalid result');
  }
});
