import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { assessSearchQuality, type SearchCase } from '../src/testing.ts';
import { newQuality, scoreSearchResult, searchExpectation } from '../src/search-quality.ts';

const captured = { query: 'private-query', expectedIds: ['loaf', 'roll'], resultIds: ['loaf', 'roll'] };

test('search quality measures relevance, ranking, duplicates and controls without echoing the plan', () => {
  const cases = [
    captured,
    { ...captured, resultIds: [] },
    { ...captured, resultIds: ['bad', 'roll', 'roll'], maxFirstRank: 1 },
    { ...captured, expectedIds: [], resultIds: [] },
    { ...captured, expectedIds: [], resultIds: ['loaf'] },
    { ...captured, resultIds: ['bad', 'loaf', 'roll'], maxFirstRank: 2, allowExtra: true },
  ];
  const before = structuredClone(cases);
  const quality = assessSearchQuality({ cases });
  assert.equal(quality.passed, 3);
  assert.equal(quality.failed, 3);
  assert.equal(quality.scored, 6);
  assert.equal(quality.negativeCases, 2);
  assert.deepEqual(quality.counts, { empty: 1, missing: 1, unexpected: 1, duplicate: 1, rank: 1, negativeHit: 1 });
  assert.deepEqual(quality.cases[2], { index: 3, expected: 2, returned: 3, matched: 1, unexpected: 1,
    duplicates: 1, firstRank: 2, issues: ['missing', 'unexpected', 'duplicate', 'rank'] });
  assert.deepEqual(quality.cases[5].issues, []);
  assert.doesNotMatch(JSON.stringify(quality), /private|loaf|roll|bad/);
  assert.deepEqual(cases, before);
});

test('the public offline menu runs without a gateway', async () => {
  const file = new URL('../../../examples/search-quality/menu.json', import.meta.url);
  const result = assessSearchQuality(JSON.parse(await readFile(file, 'utf8')));
  assert.equal(result.passed, 3);
});

test('invalid plans and malformed arrays never turn into successful control checks', () => {
  for (const change of [
    { query: '' }, { resultIds: new Array(2) }, { resultIds: ['a'.repeat(257)] },
    { resultIds: ['\u0000'] }, { expectedIds: ['a', 'a'] }, { expectedIds: [], maxFirstRank: 1 },
    { expectedIds: [], allowExtra: true }, { maxFirstRank: 0 }, { maxFirstRank: 1001 },
    { idField: 'sku' }, { resultIds: ['\ud800'] }, { query: 'é'.repeat(257) },
  ]) {
    assert.throws(() => assessSearchQuality({ cases: [{ ...captured, ...change } as SearchCase] }), /Invalid search/);
  }
  assert.throws(() => assessSearchQuality({ cases: [] }));
  assert.throws(() => assessSearchQuality({ cases: Array(501).fill(captured) }));
  const rule = { expectedIds: [], itemsPath: ['page', 'items'], idField: 'id' };
  assert.equal(searchExpectation(rule), true);
  assert.equal(searchExpectation({ ...rule, itemsPath: ['__proto__'] }), false);
  const report = newQuality(1);
  for (const value of [null, {}, { page: {} }, { page: { items: 0 } }, { page: { items: [{}] } },
    { page: { items: [{ id: 123 }] } }, { page: { items: [Object.create({ id: 'a' })] } }]) {
    assert.equal(scoreSearchResult(report, rule, value), undefined);
  }
  assert.equal(report.scored, 0);
  assert.deepEqual(scoreSearchResult(report, rule, { page: { items: [] } }), []);
  assert.equal(report.passed, 1);
});
