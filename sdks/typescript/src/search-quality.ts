/** A recorded ranking with business-owned relevance judgements. Strings are opaque and case sensitive. */
export interface SearchCase {
  query: string;
  expectedIds: string[];
  resultIds: string[];
  allowExtra?: boolean;
  maxFirstRank?: number;
}

export type SearchExpectation = Omit<SearchCase, 'query' | 'resultIds'> & {
  itemsPath: string[];
  idField: string;
};

export type SearchIssue = 'empty' | 'missing' | 'unexpected' | 'negativeHit' | 'duplicate' | 'rank';

/** Counts only. The original plan is the key to the one-based case numbers. */
export interface SearchQuality {
  planned: number;
  scored: number;
  passed: number;
  failed: number;
  positiveCases: number;
  negativeCases: number;
  counts: Record<SearchIssue, number>;
  cases: {
    index: number; expected: number; returned: number; matched: number; unexpected: number;
    duplicates: number; firstRank: number; issues: SearchIssue[];
  }[];
}

type Fields = Record<string, unknown>;
function record(v: unknown): v is Fields {
  return typeof v === 'object' && !!v && !Array.isArray(v);
}
function label(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/^ | $|[\x00-\x1f\x7f\uD800-\uDFFF\ufffd]/u.test(value) && new TextEncoder().encode(value).length <= max;
}
function field(v: unknown) {
  return typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(v) &&
    !['__proto__', 'constructor', 'prototype'].includes(v);
}
function ids(values: unknown): values is string[] {
  return Array.isArray(values) && values.length <= 1000 && Array.from(values).every(x => label(x, 256));
}

function valid(v: unknown, local: boolean): boolean {
  if (!record(v) || !ids(v.expectedIds) || new Set(v.expectedIds).size !== v.expectedIds.length) return false;
  const fields = local ? ['itemsPath', 'idField'] : ['query', 'resultIds'];
  if (!Object.keys(v).every(k => ['expectedIds', 'allowExtra', 'maxFirstRank', ...fields].includes(k))) return false;
  if (Object.hasOwn(v, 'allowExtra') && (typeof v.allowExtra !== 'boolean' || (!v.expectedIds.length && v.allowExtra))) return false;
  if (Object.hasOwn(v, 'maxFirstRank') && (!v.expectedIds.length || typeof v.maxFirstRank !== 'number' ||
    !Number.isInteger(v.maxFirstRank) || v.maxFirstRank < 1 || v.maxFirstRank > 1000)) return false;
  return local ? Array.isArray(v.itemsPath) && v.itemsPath.length <= 8 && Array.from(v.itemsPath).every(field) && field(v.idField)
    : label(v.query, 512) && ids(v.resultIds);
}

export function searchExpectation(value: unknown): value is SearchExpectation {
  return valid(value, true);
}

export function newQuality(planned: number): SearchQuality {
  return { planned, scored: 0, passed: 0, failed: 0, positiveCases: 0, negativeCases: 0,
    counts: { empty: 0, missing: 0, unexpected: 0, negativeHit: 0, duplicate: 0, rank: 0 }, cases: [] };
}

function score(report: SearchQuality, rule: SearchExpectation | SearchCase, results: string[]) {
  const expected = new Set(rule.expectedIds);
  const seen = new Set(results);
  const matched = rule.expectedIds.filter(id => seen.has(id)).length;
  const unexpected = seen.size - matched;
  const duplicates = results.length - seen.size;
  const firstRank = results.findIndex(id => expected.has(id)) + 1;
  const issues: SearchIssue[] = [];
  if (!expected.size) {
    report.negativeCases++;
    if (results.length) issues.push('negativeHit');
  } else {
    report.positiveCases++;
    if (!results.length) issues.push('empty');
    else if (matched < expected.size) issues.push('missing');
    if (unexpected && !rule.allowExtra) issues.push('unexpected');
  }
  if (duplicates) issues.push('duplicate');
  if (rule.maxFirstRank && firstRank > rule.maxFirstRank) issues.push('rank');
  for (const issue of issues) report.counts[issue]++;
  if (issues.length) report.failed++;
  else report.passed++;
  report.cases.push({ index: ++report.scored, expected: expected.size, returned: results.length,
    matched, unexpected, duplicates, firstRank, issues });
  return issues;
}

/** Score previously captured IDs without running tools, making requests or returning query text. */
export function assessSearchQuality(plan: { cases: SearchCase[] }): SearchQuality {
  const invalid = () => new TypeError('Invalid search quality plan.');
  if (!record(plan) || Object.keys(plan).length !== 1 || !Array.isArray(plan.cases) ||
      !plan.cases.length || plan.cases.length > 500) throw invalid();
  const report = newQuality(plan.cases.length);
  for (const item of plan.cases) {
    if (!valid(item, false)) throw invalid();
    score(report, item, item.resultIds);
  }
  return report;
}

/** A malformed payload can never count as a successful empty result. */
export function scoreSearchResult(report: SearchQuality, rule: SearchExpectation, content: unknown) {
  let items = content;
  for (const part of rule.itemsPath) {
    if (!record(items) || !Object.hasOwn(items, part)) return;
    items = items[part];
  }
  if (!Array.isArray(items) || items.length > 1000) return;
  const results = items.map(item => record(item) && Object.hasOwn(item, rule.idField) ? item[rule.idField] : null);
  if (ids(results)) return score(report, rule, results);
}

export function formatQuality(q: SearchQuality) {
  return [
    'Search quality  ' + q.passed + ' passed, ' + q.failed + ' failed, ' + q.scored + '/' + q.planned + ' scored',
    'Positive cases  ' + q.positiveCases + '  Negative controls  ' + q.negativeCases,
    ...q.cases.filter(c => c.issues.length).map(c => 'Case ' + c.index + '  ' + c.issues.join(', ')),
  ].join('\n');
}
