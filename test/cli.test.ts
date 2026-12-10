import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';

test('agentgate init writes a starter config and refuses to overwrite it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    assert.equal(await main(['init', dir]), 0);
    const config = await readFile(join(dir, 'agentgate.config.ts'), 'utf8');
    assert.match(config, /createAgentGateway/);
    assert.match(config, /site:/);
    assert.equal(await main(['init', dir]), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentgate --help prints usage and succeeds', async () => {
  assert.equal(await main(['--help']), 0);
});
