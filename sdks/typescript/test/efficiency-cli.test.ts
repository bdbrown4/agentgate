import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const run = (args: string[], input: string | Buffer = '', cwd?: string) =>
  spawnSync(process.execPath, ['--experimental-strip-types', cli, 'efficiency', ...args],
    { cwd, input, encoding: 'utf8', timeout: 20_000, windowsHide: true });

test('a local efficiency check is data-only and the budget is inclusive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-efficiency-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = { name: '🥖', imageUrl: 'https://shop.example/secret-photo.jpg' };
  const fixture = { items: [line], groups: [{ items: [line] }] };
  const bytes = Buffer.byteLength(JSON.stringify(fixture));
  await writeFile(join(dir, 'agentgate.config.ts'), "throw new Error('configuration must not be loaded');");
  await writeFile(join(dir, 'quote.json'), JSON.stringify(fixture, null, 2));
  const result = run(['--json', 'quote.json', '--max-bytes', String(bytes)], '', dir);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.bytes, bytes);
  assert.equal(report.estimatedTokens, Math.ceil(bytes / 4));
  assert.equal(report.maxBytes, bytes);
  assert.equal(report.overBudget, false);
  assert.equal(report.repeatedObjects, 1);
  assert.equal(report.repeatedImageUrls, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /secret-photo|shop\.example|🥖/);
});

test('stdin handles UTF-8 and prints a useful report even over budget', () => {
  const result = run(['-', '--max-bytes', '1'], '{"label":"crème"}');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Estimated tokens/);
  assert.match(result.stdout, /exceeded/);
  assert.doesNotMatch(result.stdout + result.stderr, /crème/);
  const json = run(['--json', '-', '--max-bytes', '0'], '{}');
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).overBudget, true);
});

test('invalid inputs and arguments fail without echoing the fixture', () => {
  for (const args of [[], ['-','--max-bytes'], ['--max-bytes','1.5','-'], ['-','-'],
    ['https://shop.example/private'], ['missing-private-file.json'], ['--unknown','-'], ['-']]) {
    const result = run(args, '{"id":"private"');
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /private/);
  }
  assert.equal(run(['-'], Buffer.from([34, 255, 34])).status, 2);
});

test('oversized local fixtures are rejected before parsing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'large.json'), ' '.repeat(4 * 1024 * 1024) + '{}');
  const result = run(['large.json'], '', dir);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /4 MiB/);
});
