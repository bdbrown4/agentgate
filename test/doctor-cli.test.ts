import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startDoctorSite } from './fixtures/doctor-site.ts';

// The CLI contract, exercised as a real child process: exit 0 when the run
// completes without failures, 1 when a check failed, 2 for usage errors or an
// incomplete run; --json prints the report and nothing else on stdout.

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ['--experimental-strip-types', cli, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
  }
}

test('agentgate doctor exits 0 on a healthy site', async () => {
  const site = await startDoctorSite();
  try {
    const { code, stdout } = await runCli(['doctor', site.url]);
    assert.equal(code, 0);
    assert.match(stdout, /All checks passed\./);
    assert.match(stdout, /Machine-readable discovery/);
    assert.match(stdout, /warn Text-only discoverability/);
    assert.match(stdout, /Connection readiness/);
    assert.match(stdout, /configure or approve/);
  } finally {
    await site.close();
  }
});

test('agentgate doctor --json prints the report alone on stdout', async () => {
  const site = await startDoctorSite();
  try {
    const { code, stdout, stderr } = await runCli(['doctor', site.url, '--json']);
    assert.equal(code, 0);
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.tool, 'agentgate-doctor');
    assert.equal(report.assessments.connection.outcome, 'ready');
    assert.equal(report.assessments.textOnly.markdown, 'skip');
    assert.equal(report.ok, true);
    assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  } finally {
    await site.close();
  }
});

test('agentgate doctor exits 1 when a check fails', async () => {
  const site = await startDoctorSite({ brokenGuide: true });
  try {
    const { code } = await runCli(['doctor', site.url]);
    assert.equal(code, 1);
  } finally {
    await site.close();
  }
});

test('agentgate doctor exits 2 for usage errors', async () => {
  assert.equal((await runCli(['doctor', 'http://127.0.0.1:1', '--origin'])).code, 2);
  assert.equal((await runCli(['doctor'])).code, 2);
  assert.equal((await runCli(['doctor', 'not-a-url'])).code, 2);
  assert.match((await runCli(['doctor'])).stderr, /usage/);
});

test('agentgate doctor accepts --front-door and --origin before the site URL', async () => {
  const site = await startDoctorSite({
    frontDoor: true,
    onRequest(req, res) {
      if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', '*');
    },
  });
  try {
    const { code, stdout } = await runCli(['doctor', '--front-door', '--origin', 'https://reader.example', site.url, '--json']);
    const report = JSON.parse(stdout);
    assert.equal(code, 0);
    assert.equal(report.schemaVersion, 1);
    assert.ok(report.checks.some((c: { id: string }) => c.id === 'front-door.markdown'));
    assert.equal(report.assessments.textOnly.markdown, 'none');
    assert.ok(report.checks.some((c: { id: string }) => c.id === 'origin.llms-txt'));
    assert.equal(site.toolCalls, 0);
  } finally {
    await site.close();
  }
});

test('agentgate doctor exits 2 on an incomplete run, still printing the JSON report', async () => {
  const { code, stdout } = await runCli(['doctor', 'http://127.0.0.1:1/', '--timeout', '500', '--json']);
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout).incomplete, true);
  assert.equal(JSON.parse(stdout).assessments.connection.outcome, 'incomplete');
});

test('agentgate doctor --header carries auth to a protected site', async () => {
  const site = await startDoctorSite({ requireMcpAuth: true });
  try {
    assert.equal((await runCli(['doctor', site.url])).code, 1, 'no key: the handshake check fails');
    const scheme = 'Bea' + 'rer';
    const authorized = await runCli(['doctor', site.url, '--header', `authorization: ${scheme} ${site.key}`, '--json']);
    assert.equal(authorized.code, 0);
    assert.equal(JSON.parse(authorized.stdout).ok, true);
  } finally {
    await site.close();
  }
});

test('agentgate doctor --expect-tools and --disable are honored', async () => {
  const site = await startDoctorSite();
  try {
    assert.equal((await runCli(['doctor', site.url, '--expect-tools', 'list_orders'])).code, 0);
    assert.equal((await runCli(['doctor', site.url, '--expect-tools', 'ghost_tool'])).code, 1);
    assert.equal((await runCli(['doctor', site.url, '--disable', 'mcp'])).code, 0);
  } finally {
    await site.close();
  }
});
