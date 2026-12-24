import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const peer = fileURLToPath(new URL('./fixtures/doctor-stdio.mjs', import.meta.url));

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentgate stdio '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'agentgate.config.ts'), "throw new Error('private-stdio-config should never load');");
  let sequence = 0;
  return (mode: string, flags: string[] = [], args: string[] = [], separator = true) => {
    const trace = join(cwd, `peer ${sequence++}.jsonl`);
    const command = mode === 'missing' ? [join(cwd, 'private-stdio-missing')] : [process.execPath, peer, mode, trace, ...args];
    const run = spawnSync(process.execPath, [
      '--experimental-strip-types', cli, 'doctor', '--stdio', ...flags, ...(separator ? ['--'] : []), ...command,
    ], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 15_000,
      env: { ...process.env, DOCTOR_PRIVATE: 'private-stdio-ambient', DOCTOR_ALLOWED: 'private-stdio-allowed' },
    });
    assert.ifError(run.error);
    assert.doesNotMatch(run.stdout + run.stderr, /private-stdio-/);
    const entries = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const messages = entries.filter(item => item.jsonrpc);
    assert.ok(!messages.some(item => item.method === 'tools/call'));
    return { ...run, start: entries[0], eof: entries.at(-1)?.eof, messages };
  };
}

test('stdio performs the handshake, handles server messages and follows cursors without calling tools', t => {
  const run = fixture(t);
  const args = ['--timeout', 'bad', '--header', 'private-stdio-argument', 'literal $HOME (a & b)'];
  const result = run('conversation', ['--json', '--expect-tools', 'lookup,find'], args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.start, { args, inherited: false, forwarded: false });
  const report = JSON.parse(result.stdout);
  assert.equal(report.transport, 'stdio');
  assert.equal(report.ok, true);
  assert.equal(report.incomplete, false);
  assert.equal(report.handshake.method, 'initialize');
  assert.equal(report.toolCalls, 0);
  assert.deepEqual(report.tools, { count: 2, listed: ['find', 'lookup'] });
  const requests = result.messages.filter(item => item.method);
  assert.deepEqual(requests.map(m => m.method), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
  assert.equal(requests[1].params.protocolVersion, '2025-11-25');
  assert.equal('id' in requests[2], false);
  assert.equal(requests[4].params.cursor, 'private-stdio-cursor');
  assert.deepEqual(result.messages.find(m => m.id === 'health').result, {});
  assert.equal(result.messages.find(m => m.id === 'refuse').error.code, -32601);
  assert.equal(result.eof, true, 'close stdin on success');
});

test('stdio 2026 requests carry self-describing metadata and skip legacy initialization', t => {
  const result = fixture(t)('modern', ['--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.handshake.method, 'server/discover');
  assert.equal(report.handshake.protocolVersion, '2026-07-28');
  assert.equal(report.toolCalls, 0);
  assert.deepEqual(result.messages.map(m => m.method), ['server/discover', 'tools/list']);
  for (const m of result.messages) {
    assert.equal(m.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.deepEqual(m.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
  }
});

test('stdio can initialize a legacy peer that silently ignores discovery', t => {
  const result = fixture(t)('ignore', ['--json', '--timeout', '1000']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).handshake.method, 'initialize');
  assert.deepEqual(result.messages.map(m => m.method), ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
});

test('stdio only downgrades a version rejection that advertises legacy support', t => {
  const run = fixture(t);
  const legacy = run('legacy-version', ['--json']);
  assert.equal(legacy.status, 0);
  assert.equal(JSON.parse(legacy.stdout).handshake.method, 'initialize');
  for (const mode of ['unsupported', 'incomplete', 'cache']) {
    const result = run(mode, ['--json']);
    assert.equal(result.status, 1, mode);
    assert.ok(!result.messages.some(m => m.method === 'initialize'));
  }
});

test('a server ignoring stdin EOF cannot keep the CLI open', t => {
  const start = Date.now();
  const result = fixture(t)('linger', ['--json']);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.eof, true);
  assert.ok(Date.now() - start < 8000);
});

test('--legacy connects directly to the official MCP SDK stdio server', t => {
  const result = fixture(t)('sdk', ['--json', '--legacy', '--expect-tools', 'find']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.handshake.method, 'initialize');
  assert.deepEqual(report.tools.listed, ['find']);
  assert.equal(report.toolCalls, 0);
  assert.deepEqual(result.messages.map(m => m.method), ['initialize', 'notifications/initialized', 'tools/list']);
});

test('stdio only forwards explicitly requested environment values and supports human output', t => {
  const result = fixture(t)('ok', ['--env', 'DOCTOR_ALLOWED'], ['--json', '--help']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.start, { args: ['--json', '--help'], inherited: false, forwarded: true });
  assert.match(result.stdout, /stdio/i);
});

test('stdio summarizes a BrowserDo-style mix of explicit read-only hints and defaults in JSON and text', t => {
  const run = fixture(t);
  const result = run('browser-hints', ['--json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.tools.count, 32);
  assert.equal(report.summary.warn, 0);
  const check = report.checks.find((item: { id: string }) => item.id === 'mcp.annotations');
  assert.equal(check.status, 'pass');
  assert.equal(check.observed, '7 marked read-only, 0 with other hints, 25 using MCP defaults');
  const human = run('browser-hints');
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.ok(human.stdout.includes(check.observed));
});

test('a resource-only server skips listing and fails only an explicit tool expectation', t => {
  const run = fixture(t);
  for (const expected of [false, true]) {
    const result = run('resources', expected ? ['--json', '--expect-tools', 'find'] : ['--json']);
    assert.equal(result.status, expected ? 1 : 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.summary.skip, 1);
    assert.equal(report.tools.count, 0);
    assert.deepEqual(result.messages.map(m => m.method), ['server/discover', 'initialize', 'notifications/initialized']);
  }
});

test('stdio usage errors do not start the specified command', t => {
  const run = fixture(t);
  for (const flags of [['--header', 'Authorization: private-stdio-header'], ['--front-door'],
    ['--expect-tools', '--json'], ['--timeout', '0'], ['--env', 'BAD=private-stdio-value'],
    ['--unknown'], ['https://example.invalid']]) {
    const result = run('ok', flags);
    assert.equal(result.status, 2, flags[0]);
    assert.equal(result.start, undefined);
  }
  const ambiguous = run('ok', [], [], false);
  assert.equal(ambiguous.status, 2);
  assert.equal(ambiguous.start, undefined);
});

test('stdio reports malformed messages, failed negotiation and invalid listings without echoing the peer', t => {
  const run = fixture(t);
  for (const mode of ['server-request', 'garbled', 'encoding', 'long-line', 'notifications',
    'rpc-error', 'bad-id', 'version', 'schema', 'list', 'repeat', 'missing-tool']) {
    const result = run(mode, mode === 'missing-tool' ? ['--json', '--expect-tools', 'find,lookup'] : ['--json']);
    assert.equal(result.status, 1, mode + ': ' + result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.toolCalls, 0);
    assert.ok(report.checks.some((check: { status: string }) => check.status === 'fail'));
    if (mode === 'repeat') assert.equal(result.messages.filter(m => m.method === 'tools/list').length, 2);
  }
});

test('stdio spawn, initialization and listing timeouts produce bounded incomplete reports', t => {
  const run = fixture(t);
  for (const mode of ['missing', 'hang', 'hang-list']) {
    const result = run(mode, ['--json', '--timeout', '1000']);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.incomplete, true);
    assert.equal(report.toolCalls, 0);
    if (mode === 'hang') assert.equal(result.messages.at(-1).method, 'initialize');
    if (mode === 'hang-list') {
      assert.equal(result.messages.at(-1).method, 'tools/list');
      assert.equal(report.handshake.method, 'initialize');
    }
  }
});
