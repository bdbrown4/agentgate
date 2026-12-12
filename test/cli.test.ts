import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

async function withStdout(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => { chunks.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { code, out: chunks.join('') };
  } finally {
    process.stdout.write = original;
  }
}

const localIndex = () => pathToFileURL(join(process.cwd(), 'src', 'index.ts')).href;

test('agentgate init suggests the published package name and ships a working tool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    const { code, out } = await withStdout(() => main(['init', dir]));
    assert.equal(code, 0);
    assert.match(out, /npm install @bdbrown4\/agentgate/);
    const config = await readFile(join(dir, 'agentgate.config.ts'), 'utf8');
    assert.match(config, /name: 'search_products'/);
    assert.match(config, /handler:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentgate check refuses a directory with no config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    assert.equal(await main(['check', dir]), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentgate check reports interfaces and tools for a real config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    await writeFile(join(dir, 'agentgate.config.ts'), `import { createAgentGateway } from '${localIndex()}';
export const gateway = createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  auth: { keys: [{ key: 'super-secret-value', name: 'storefront', scopes: ['quotes:write'] }] },
  mcp: { tools: [{ name: 'search_products', description: 'Search', inputSchema: { type: 'object' }, handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }] },
});
`, 'utf8');
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 0);
    assert.match(out, /Mentor Kitchen Supply \(https:\/\/kitchen\.example\)/);
    assert.match(out, /interfaces  mcp, a2a, llms\.txt, ai-catalog/);
    assert.match(out, /1 API key\(s\): storefront/);
    assert.match(out, /search_products \(no scopes\)/);
    assert.match(out, /No problems found/);
    assert.ok(!out.includes('super-secret-value'), 'check never prints key values');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentgate check flags the placeholder starter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    await main(['init', dir]);
    const file = join(dir, 'agentgate.config.ts');
    const config = (await readFile(file, 'utf8')).replace("'@bdbrown4/agentgate'", `'${localIndex()}'`);
    await writeFile(file, config, 'utf8');
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 1);
    assert.match(out, /placeholder/);
    assert.match(out, /next: edit agentgate\.config\.ts/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
