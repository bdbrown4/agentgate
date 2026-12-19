import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMcpConnectionCard, createAgentGateway, validateRegistryManifest } from '../src/index.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const run = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--experimental-strip-types', cli, 'registry', ...args],
    { cwd, encoding: 'utf8', timeout: 20_000, windowsHide: true });

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('registry export emits clean JSON and validate checks it without loading a config', async t => {
  const dir = await scratch(t);
  const card = buildMcpConnectionCard(createAgentGateway({
    site: { name: 'Café', url: 'https://example.com' },
    mcp: { serverInfo: { name: 'com.example/cafe', version: '2.0.0' } },
  }));
  await writeFile(join(dir, 'agentgate.config.ts'), "throw new Error('must not load config')");
  await writeFile(join(dir, 'card.json'), JSON.stringify(card));
  const exported = run(dir, 'export', 'card.json');
  assert.equal(exported.status, 0, exported.stderr);
  const manifest = JSON.parse(exported.stdout);
  assert.match(manifest.description, /Café/);
  assert.equal(validateRegistryManifest(manifest), null);
  await writeFile(join(dir, 'server.json'), exported.stdout);
  const checked = run(dir, 'validate', 'server.json');
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /local validation/);
  assert.match(run(dir, '--help').stdout, /offline/);
});

test('registry diagnostics do not echo malformed JSON, URLs or private fields', async t => {
  const dir = await scratch(t);
  await writeFile(join(dir, 'unsupported.json'), JSON.stringify({ 'private-field': 'secret' }));
  for (const action of ['export', 'validate']) {
    const bad = run(dir, action, 'unsupported.json');
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /unsupported fields/);
    assert.doesNotMatch(bad.stderr, /private|secret/);
  }
  await writeFile(join(dir, 'broken.json'), '{"private-id":');
  await writeFile(join(dir, 'encoding.json'), Buffer.from([34, 255, 34]));
  await writeFile(join(dir, 'large.json'), ' '.repeat(1024 * 1024) + '{}');
  for (const args of [
    ['publish', 'private.json'], ['export', 'https://example.com/private.json'],
    ['validate', '\\\\private\\folder\\file.json'], ['export', 'broken.json'],
    ['export', 'encoding.json'], ['validate', 'large.json'], ['export', 'missing-private.json'],
  ]) {
    const failure = run(dir, ...args);
    assert.equal(failure.status, 2, failure.stderr);
    assert.equal(failure.stdout, '');
    assert.doesNotMatch(failure.stderr, /private|secret/);
  }
});
