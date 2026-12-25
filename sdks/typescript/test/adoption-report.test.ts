import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const script = new URL('../../../demo/hosted/report.mjs', import.meta.url);
const example = {
  date: '2027-01-03', writes: 2, docs_view: 3, playground_run: 0, demo_discovery: 4, demo_list: 2, demo_tool: 1,
};

// Keep the operator's real env and deployed SDK out of tests.
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'adoption-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, 'report.mjs');
  const ledger = join(dir, 'ledger-private.json');
  const input = join(dir, 'input-private.json');
  copyFileSync(script, report);
  writeFileSync(input, '[]');
  const preload = "Date.now = () => Date.parse('2027-01-03T00:10:00Z'); globalThis.fetch = () => process.exit(3);";
  function run(flags: string[], expected = 0, env: Record<string, string> = {}) {
    const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), report, ...flags], {
      encoding: 'utf8', timeout: 10_000,
      env: { SystemRoot: process.env.SystemRoot, TZ: 'America/Los_Angeles', ...env },
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /PRIVATE|secret-project|\bat file:|https?:\/\//);
    assert.ok(!child.stdout.includes(dir) && !child.stderr.includes(dir));
    assert.equal(child.status, expected, child.stderr);
    assert.equal(expected === 0 ? child.stderr : child.stdout, '');
    return expected === 0 ? child.stdout : child.stderr;
  }
  return { dir, run, input, ledger };
}

test('adoption CLI reads a private Blob once per UTC day through today, without listing the store', t => {
  const { dir, run } = fixture(t);
  const mock = join(dir, 'out', 'catalog', 'node_modules', '@vercel', 'blob');
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, 'index.js'), `
    const assert = require('node:assert/strict');
    let calls = 0;
    exports.get = async (path, opts) => {
      const date = new Date(Date.now() - (6 - calls++) * 86400000).toISOString().slice(0, 10);
      assert.equal(path, 'ag/daily/' + date + '.json');
      assert.equal(opts.access, 'private');
      assert.equal(opts.useCache, false);
      assert.equal(opts.token, undefined); // Vercel SDK resolves OIDC or the managed Blob token.
      assert.equal(opts.oidcToken, undefined);
      assert.ok(opts.abortSignal instanceof AbortSignal && !opts.abortSignal.aborted);
      if (process.env.FAIL) throw new Error(process.env.BLOB_READ_WRITE_TOKEN + ' https://private.example/');
      if (calls === 1 || process.env.EMPTY) return null;
      const row = { ...${JSON.stringify(example)}, date: process.env.WRONG_DATE || date };
      return { statusCode: 200, stream: Response.json(row).body };
    };
  `);
  const env = { BLOB_READ_WRITE_TOKEN: 'PRIVATE-token' };
  const report = JSON.parse(run(['--json'], 0, env));
  assert.equal(report.from, '2026-12-28');
  assert.equal(report.through, '2027-01-03');
  assert.equal(report.days, 7);
  assert.equal(report.daily.length, 7);
  assert.deepEqual(report.coverage, { observed: 6, limited: 0, unavailable: 1 });
  assert.deepEqual(report.totals, {
    docs_view: 18, playground_run: 0, demo_discovery: 24, demo_list: 12, demo_tool: 6,
    independent_integrations: null,
  });
  const missing = JSON.parse(run(['--json'], 0, {
    BLOB_STORE_ID: 'PRIVATE-id', VERCEL_OIDC_TOKEN: 'PRIVATE-oidc', EMPTY: '1',
  }));
  assert.deepEqual(missing.coverage, { observed: 0, limited: 0, unavailable: 7 });
  assert.ok(Object.values(missing.totals).every(value => value === null));
  assert.ok(missing.daily.every((day: { status: string }) => day.status === 'unavailable'));
  assert.match(run([], 1, { ...env, FAIL: '1' }), /Could not read private adoption/);
  assert.match(run([], 1, { ...env, WRONG_DATE: '2026-01-01' }), /Invalid or duplicate/);
  assert.match(run([], 1), /managed Blob/);
});

test('offline reports distinguish observed zeros, missing records, and capped days', t => {
  const { run, input } = fixture(t);
  writeFileSync(input, JSON.stringify([
    { ...example, writes: 18 }, { ...example, date: '2027-01-01', writes: 17, docs_view: 0 },
    { ...example, date: '2027-01-02', writes: 19 }, { ...example, date: '2026-11-02' },
  ]));
  const flags = ['--input', input, '--days', '4'];
  const report = JSON.parse(run([...flags, '--json']));
  assert.deepEqual(report.coverage, { observed: 1, unavailable: 1, limited: 2 });
  assert.equal(report.daily[0].docs_view, null);
  assert.equal(report.daily[0].writes, null);
  assert.equal(report.daily[1].docs_view, 0);
  assert.equal(report.daily[1].status, 'observed');
  assert.equal(report.daily[3].writes, 18);
  assert.equal(report.daily[3].status, 'limited');
  assert.equal(report.totals.docs_view, 6);
  assert.equal(report.totals.playground_run, 0);
  const text = run(flags);
  assert.match(text, /today is partial/);
  assert.match(text, /18-write cap/);
  assert.match(text, /unavailable\s+2026-12-31/);
  assert.match(text, /limited\s+2027-01-02, 2027-01-03/);
  assert.match(text, /independent_integrations\s+unknown/);
});

test('the private ledger counts only first verified independent confirmations in the period', t => {
  const { input, ledger: path, run } = fixture(t);
  const flags = ['--ledger', path, '--input', input, '--days', '3', '--json'];
  assert.equal(JSON.parse(run(flags)).totals.independent_integrations, null);
  writeFileSync(path, '[]');
  assert.equal(JSON.parse(run(flags)).totals.independent_integrations, 0);
  const row = { project: 'secret-project-1', independent: true, confirmed: '2027-01-03', evidence: 'maintainer' };
  writeFileSync(path, JSON.stringify([
    row, { ...row, confirmed: '2027-01-01', evidence: 'public-source' },
    { ...row, project: 'earlier' }, { ...row, project: 'earlier', confirmed: '2026-12-31' },
    { ...row, project: 'second' }, { ...row, project: 'owned', independent: false },
    { ...row, project: 'unverified', evidence: 'download' }, { ...row, project: 'pending', confirmed: null },
    { ...row, project: 'later', confirmed: '2027-01-04' },
  ]));
  const output = run(flags);
  assert.doesNotMatch(output, /maintainer|public-source|earlier|unverified/);
  const report = JSON.parse(output);
  assert.deepEqual(report.daily.map((day: { independent_integrations: number }) => day.independent_integrations), [1, 0, 1]);
  assert.equal(report.totals.independent_integrations, 2);
  assert.equal(report.totals.demo_list, null);
});

test('bad inputs fail without disclosing paths, IDs or raw storage errors', t => {
  const { run, ledger, input } = fixture(t);
  assert.equal(JSON.parse(run(['--input', input, '--days', '90', '--json'])).coverage.unavailable, 90);
  writeFileSync(ledger, JSON.stringify([{ project: 'secret-project', independent: true, confirmed: '2026-02-30', evidence: 'maintainer' }]));
  assert.match(run(['--ledger', ledger], 1), /ledger format/);
  for (const flags of [['--days', '0'], ['--days', '91'], ['--days', '1.5'], ['--PRIVATE']]) {
    assert.match(run(flags, 1), /Usage/);
  }
  for (const value of [null, [example, example], [{ ...example, date: '2027-02-29' }], [{ ...example, writes: -1 }],
    [{ ...example, docs_view: 'PRIVATE' }], [{ ...example, demo_tool: 2 ** 53 }], [{ date: example.date }]]) {
    writeFileSync(input, JSON.stringify(value));
    assert.match(run(['--input', input], 1), /Invalid or duplicate/);
  }
  writeFileSync(input, 'PRIVATE');
  assert.match(run(['--input', input], 1), /offline daily records/);
});
