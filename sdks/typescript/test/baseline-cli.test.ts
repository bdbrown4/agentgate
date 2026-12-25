import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function baseline(args: string[], header = '') {
  const env = { ...process.env, TEST_BASELINE_AUTH: header };
  try {
    const { stdout, stderr } = await run(process.execPath, ['--experimental-strip-types', cli, 'baseline', ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const error = e as { stdout: string; stderr: string; code: number };
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

test('CLI captures privately, refuses to overwrite, and compares with machine-readable exit codes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = await startDoctorSite();
  t.after(() => site.close());
  const path = join(dir, 'candidate.json');
  const controls = [site.url, '--profile', 'staff', '--json', '--timeout', '5000', '--header-env', 'TEST_BASELINE_AUTH'];
  const capture = ['capture', ...controls, '--endpoint', site.origin + '/mcp', '--out', path];
  const compare = ['compare', ...controls, '--against', path];
  const secret = 'X-API-Key: ' + site.key;
  const created = await baseline(capture, secret);
  assert.equal(created.code, 0, created.stdout + created.stderr);
  assert.deepEqual(JSON.parse(created.stdout), {
    kind: 'agentgate-baseline-capture', schemaVersion: 1, status: 'captured', toolCount: 2, toolCalls: 0,
  });
  const text = await readFile(path, 'utf8');
  const artifact = JSON.parse(text);
  assert.equal(artifact.auth, 'x-api-key');
  assert.doesNotMatch(text + created.stdout + created.stderr, /fixture-key|X-API-Key:/);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  const repeated = await baseline(capture, secret);
  assert.equal(repeated.code, 2);
  assert.equal(await readFile(path, 'utf8'), text);
  const same = await baseline(compare, secret);
  assert.equal(same.code, 0, same.stdout + same.stderr);
  assert.deepEqual(JSON.parse(same.stdout), {
    kind: 'agentgate-baseline-comparison', schemaVersion: 1, status: 'pass',
    reason: 'MCP contract matches', toolCalls: 0, changes: [],
  });
  await writeFile(path, JSON.stringify({ ...artifact, tools: [] }));
  const review = await baseline(compare, secret);
  assert.equal(review.code, 1);
  assert.equal(JSON.parse(review.stdout).status, 'review');
  assert.deepEqual(JSON.parse(review.stdout).changes.map((item: { field: string }) => item.field), ['added', 'added']);
  await writeFile(path, 'bad private input');
  const invalid = await baseline(compare, secret);
  assert.equal(invalid.code, 2);
  assert.equal(JSON.parse(invalid.stdout).status, 'inconclusive');
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /bad private input|fixture-key/);
  assert.equal(site.toolCalls, 0);
});

test('CLI rejects unknown flags, repeated options, raw secrets and malformed env headers without probing', async t => {
  let requests = 0;
  const site = await startDoctorSite({ onRequest() { requests++; } });
  t.after(() => site.close());
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'unused.json');
  const start = ['capture', site.url, '--profile', 'public', '--out', out];
  for (const args of [['--header', 'Authorization: Bearer PRIVATE_VALUE'], ['--allow-cross-origin'],
    ['--profile', 'staff'], ['--json', '--json'], ['--timeout', '1s'], ['--against', out], ['--header-env', 'TEST_BASELINE_AUTH']]) {
    const result = await baseline([...start, ...args], 'Cookie: PRIVATE_VALUE');
    assert.equal(result.code, 2);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_VALUE/);
  }
  assert.equal(requests, 0);
  await assert.rejects(stat(out));
});
