import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DoctorCase } from '../src/doctor-cases.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const peer = fileURLToPath(new URL('./fixtures/doctor-functional.mjs', import.meta.url));
const cases: DoctorCase[] = [
  { tool: 'find', arguments: { term: 'private-case-1' }, expect: { textIncludes: 'private-case-match' } },
  { tool: 'lookup', arguments: { term: 'private-case-2' }, expect: { structuredContent: { found: true } } },
  { tool: 'find', arguments: { term: 'private-case-3' }, expect: { textIncludes: 'private-case-match' } },
];

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'private-case-root '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'private-case-plan.json');
  const authorize = ['--cases', path, '--allow-tools', 'lookup,find'];
  let sequence = 0;
  function run(mode: string, flags = authorize, plan: unknown = { cases }, json = true, after: string[] = []) {
    writeFileSync(path, JSON.stringify(plan));
    const trace = join(cwd, 'private-case-trace-' + sequence++);
    const args = mode === 'url' ? ['http://127.0.0.1:1/', ...flags] :
      ['--stdio', ...(json ? ['--json'] : []), ...flags, '--', process.execPath, peer, mode, trace, ...after];
    const child = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'doctor', ...args],
      { cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /private-case-/);
    const events = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const requests = events.filter(item => item.method);
    const calls = requests.filter(item => item.method === 'tools/call');
    return { ...child, started: events[0]?.started, requests, calls };
  }
  return { run, authorize, path };
}

function statuses(report: { checks: { id: string; status: string }[] }) {
  return report.checks.filter(c => c.id.startsWith('mcp.case.')).map(c => [c.id, c.status]);
}

test('an invalid plan or missing, duplicate or mismatched authorization never starts the peer', t => {
  const { run, path, authorize } = fixture(t);
  for (const flags of [
    ['--cases', path], ['--allow-tools', 'find,lookup'],
    [...authorize, '--cases', path], [...authorize, '--allow-tools', 'lookup,find'],
    ...['find', 'find,lookup,other', 'lookup,find,find', '*'].map(names => ['--cases', path, '--allow-tools', names]),
  ]) {
    const result = run('ok', flags);
    assert.equal(result.status, 2);
    assert.equal(result.started, undefined);
  }
  const invalid = run('ok', authorize, { cases: [cases[0], { ...cases[1], expect: {} }] });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.started, undefined);
  for (const flags of [['--cases', path], ['--allow-tools', 'find'], authorize]) {
    assert.equal(run('url', flags).status, 2);
  }
});

test('metadata-only mode ignores lookalike server arguments after the separator', t => {
  const { run, authorize } = fixture(t);
  const result = run('ok', ['--expect-tools', 'lookup,find'], undefined, true, authorize);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.started, true);
  assert.equal(result.calls.length, 0);
  assert.equal(JSON.parse(result.stdout).toolCalls, 0);
});

test('modern and legacy peers get only the approved calls in order after the entire listing', t => {
  const { run } = fixture(t);
  for (const mode of ['modern', 'legacy']) {
    const result = run(mode);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.toolCalls, 3);
    assert.deepEqual(statuses(report), [['mcp.case.1', 'pass'], ['mcp.case.2', 'pass'], ['mcp.case.3', 'pass']]);
    assert.deepEqual(result.requests.map(m => m.method), ['server/discover',
      ...(mode === 'legacy' ? ['initialize', 'notifications/initialized'] : []),
      'tools/list', 'tools/list', 'tools/call', 'tools/call', 'tools/call']);
    for (const [i, call] of result.calls.entries()) {
      assert.equal(call.params.name, cases[i].tool);
      assert.deepEqual(call.params.arguments, cases[i].arguments);
      if (mode === 'legacy') assert.equal(call.params._meta, undefined);
      else assert.equal(call.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    }
  }
});

test('listing failures, absent tools and a bad argument in the final case prevent every call', t => {
  const { run, authorize } = fixture(t);
  for (const result of [
    run('bad-list'), run('no-tools'), run('ok', [...authorize, '--expect-tools', 'other']),
    run('ok', [...authorize.slice(0, 3), 'lookup,find,missing'], { cases: [...cases, { ...cases[0], tool: 'missing' }] }),
    run('ok', authorize, { cases: [...cases, { ...cases[0], arguments: { term: 3 } }] }),
  ]) {
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.started, true);
    assert.equal(result.calls.length, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.toolCalls, 0);
  }
});

test('failed assertions, errors and timeouts count the attempt, skip later cases and never retry', t => {
  const { run, authorize } = fixture(t);
  for (const mode of ['mismatch', 'tool-error', 'rpc-error', 'partial', 'timeout']) {
    const flags = mode === 'timeout' ? [...authorize, '--timeout', '1500'] : authorize;
    const plan = mode === 'mismatch' ? [cases[0], { ...cases[1], expect: { textIncludes: 'private-case-absent' } }, cases[2]] : cases;
    const result = run(mode, flags, { cases: plan });
    assert.equal(result.status, mode === 'timeout' ? 2 : 1, mode + result.stdout);
    assert.deepEqual(result.calls.map(m => m.params.name), ['find', 'lookup']);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.incomplete, mode === 'timeout');
    assert.equal(report.toolCalls, 2);
    assert.deepEqual(statuses(report), [['mcp.case.1', 'pass'], ['mcp.case.2', 'fail'], ['mcp.case.3', 'skip']]);
  }
});

test('human-readable output counts actual calls and omits private data', t => {
  const { run, authorize } = fixture(t);
  const result = run('tool-error', authorize, undefined, false);
  assert.equal(result.status, 1);
  assert.equal(result.calls.length, 2);
  assert.match(result.stdout, /2 (?:business )?tool calls/);
});
