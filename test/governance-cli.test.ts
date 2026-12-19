import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAgentGateway } from '../src/index.ts';
import { buildGovernanceReport } from '../src/governance.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'agentgate-governance-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const write = (name: string, body: string | Buffer) => writeFile(join(cwd, name), body);
  const run = (...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', cli, 'governance', ...args],
    { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true });
  const gateway = createAgentGateway({
    site: { name: 'Private', url: 'https://example.com' },
    mcp: { tools: [{ name: 'private_tool', public: true, inputSchema: { type: 'object' },
      handler: () => { throw new Error('must not execute'); } }] },
  });
  const report = buildGovernanceReport(gateway, { deployment: 'private', release: 'r1' });
  await write('approved.json', JSON.stringify(report));
  await write('agentgate.config.ts', 'throw new Error("must not load private config")');
  return { report, write, run };
}

test('governance CLI prints aggregate JSON and signals policy changes and inconsistencies', async t => {
  const { report, write, run } = await fixture(t);
  const summary = run('summary', 'approved.json');
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(JSON.parse(summary.stdout).tools.public, 1);
  assert.doesNotMatch(summary.stdout, /private/);
  const same = run('diff', 'approved.json', 'approved.json', '--json');
  assert.equal(same.status, 0, same.stderr);
  assert.deepEqual(JSON.parse(same.stdout).changes, []);
  report.policy.tools[0].consistent = false;
  await write('changed.json', JSON.stringify(report));
  const diff = run('diff', 'approved.json', 'changed.json');
  assert.equal(diff.status, 1, diff.stderr);
  assert.equal(JSON.parse(diff.stdout).changes[0].field, 'consistent');
  assert.doesNotMatch(diff.stdout, /private/);
  assert.equal(run('summary', 'changed.json').status, 1);
});

test('governance CLI rejects unsupported input and keeps parser diagnostics private', async t => {
  const { report, write, run } = await fixture(t);
  await write('mismatch.json', JSON.stringify({ ...report, deployment: 'private-other' }));
  await write('extra.json', JSON.stringify({ ...report, secret: 'private-field' }));
  await write('private.json', '{"private":');
  await write('encoding.json', Buffer.from([34, 255, 34]));
  await write('large.json', ' '.repeat(4 * 1024 * 1024) + '{}');
  for (const args of [
    ['diff', 'approved.json', 'mismatch.json'], ['summary', 'extra.json'], ['summary', 'private.json'],
    ['summary', 'encoding.json'], ['summary', 'large.json'], ['summary', 'approved.json', '--other'],
    ['summary', 'https://example.com/private.json'], ['summary', '\\\\private\\file.json'],
    ['diff', 'approved.json'], ['summary', '--json'], ['summary', 'approved.json', '--json', '--json'],
    ['summary', 'missing-private.json'], ['summary', 'agentgate.config.ts'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private|must not load/i);
  }
});
