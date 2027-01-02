import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkGateway, main, renderGuidedConfig, startServer } from '../src/cli.ts';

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

const localIndex = new URL('../src/index.ts', import.meta.url).href;

test('agentgate init suggests the published package name and ships a working tool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    const { code, out } = await withStdout(() => main(['init', dir]));
    assert.equal(code, 0);
    assert.match(out, /npm install @bdbrown4\/agentgate/);
    assert.ok(out.includes('from ' + dir));
    assert.match(out, /npx @bdbrown4\/agentgate check/);
    assert.match(out, /npx @bdbrown4\/agentgate serve/);
    assert.doesNotMatch(out, /npx agentgate /);
    const config = await readFile(join(dir, 'agentgate.config.ts'), 'utf8');
    assert.match(config, /name: 'search_products'/);
    assert.match(config, /requireExplicitPolicy: true/);
    assert.match(config, /public: true/);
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
    await writeFile(join(dir, 'agentgate.config.ts'), `import { createAgentGateway } from '${localIndex}';
export const gateway = createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  auth: { keys: [{ key: 'super-secret-value', name: 'storefront', scopes: ['quotes:write'] }] },
  mcp: { tools: [{ name: 'search_products', public: true, description: 'Search', inputSchema: { type: 'object' }, handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }] },
});
`, 'utf8');
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 0);
    assert.match(out, /Mentor Kitchen Supply \(https:\/\/kitchen\.example\)/);
    assert.match(out, /interfaces  mcp, a2a, llms\.txt, ai-catalog/);
    assert.match(out, /1 API key\(s\): storefront/);
    assert.match(out, /search_products \(public\)/);
    assert.match(out, /explicit tool policies/);
    assert.match(out, /No problems found/);
    assert.ok(!out.includes('super-secret-value'), 'check never prints key values');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check reports every undeclared tool under v2 compatibility without failing the migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    await writeFile(join(dir, 'agentgate.config.ts'), `import { createAgentGateway } from '${localIndex}';
const item = { inputSchema: { type: 'object' }, handler: () => ({ content: [] }) };
export const gateway = createAgentGateway({
  site: { name: 'Shop', url: 'https://shop.example' },
  access: { requireExplicitPolicy: false },
  mcp: { tools: [{ ...item, name: 'browse' }, { ...item, name: 'public_item', public: true }] },
});
gateway.registry.tools.register({ ...item, name: 'late' });
`, 'utf8');
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 0);
    assert.match(out, /warning.*browse, late.*public: true.*scopes/);
    assert.match(out, /Remove access\.requireExplicitPolicy: false/);
    assert.doesNotMatch(out, /warning.*public_item|No problems found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('check recognizes non-key identity sources', async () => {
  const { createAgentGateway } = await import('../src/index.ts');
  for (const source of [{ verify: () => undefined }, { authenticators: [{ authenticate: () => undefined }] }, { oauth: {} }]) {
    const gateway = createAgentGateway({
      site: { name: 'Shop', url: 'https://shop.example' },
      auth: { required: true, ...source },
      mcp: { tools: [{ name: 'orders', scopes: ['orders:read'], inputSchema: { type: 'object' }, handler: () => ({ content: [] }) }] },
    });
    const result = checkGateway(gateway);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.warnings, []);
    assert.doesNotMatch(result.report, /public tools only|no identity source/);
    assert.match(result.report, /orders \(scopes: orders:read\)/);
  }
});

test('agentgate serve answers llms.txt and MCP over a real HTTP server', async () => {
  const { createAgentGateway } = await import('../src/index.ts');
  const gateway = createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
    mcp: { tools: [{ name: 'ping', public: true, description: 'Ping', inputSchema: { type: 'object' }, handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }) }] },
  });
  const { server, url } = await startServer(gateway, { port: 0 });
  try {
    const llms = await fetch(`${url}/llms.txt`);
    assert.equal(llms.status, 200);
    assert.match(await llms.text(), /Mentor Kitchen Supply/);
    const init = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    });
    assert.equal(init.status, 200);
    assert.match(await init.text(), /serverInfo/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('agentgate check flags the placeholder starter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    await main(['init', dir]);
    const file = join(dir, 'agentgate.config.ts');
    const config = (await readFile(file, 'utf8')).replace("'@bdbrown4/agentgate'", `'${localIndex}'`);
    await writeFile(file, config, 'utf8');
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 1);
    assert.match(out, /placeholder/);
    assert.match(out, /next: edit agentgate\.config\.ts/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agentgate simulate runs a scripted conversation against the config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-'));
  try {
    await main(['init', dir]);
    const file = join(dir, 'agentgate.config.ts');
    await writeFile(file, (await readFile(file, 'utf8')).replace("'@bdbrown4/agentgate'", `'${localIndex}'`), 'utf8');
    const chunks: string[] = [];
    const out = { write(chunk: string) { chunks.push(chunk); return true; } };
    const { simulate } = await import('../src/cli.ts');
    assert.equal(await simulate(dir, out as unknown as NodeJS.WritableStream), 0);
    const text = chunks.join('');
    assert.match(text, /ok +MCP initialize/);
    assert.match(text, /ok +MCP tools\/list - 1 tool\(s\): search_products/);
    assert.match(text, /ok +MCP tools\/call search_products \{"query":"example"\}/);
    assert.match(text, /ok +A2A agent card/);
    assert.match(text, /ok +A2A message\/send/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('guided setup writes a tailored config that passes check', async () => {
  const { Readable } = await import('node:stream');
  const { guidedInit } = await import('../src/cli.ts');
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-guided-'));
  try {
    const answers = Readable.from(['Mentor Kitchen Supply\n', 'https://kitchen.example\n', 'Book kayaks by the hour\n', 'n\n', 'echo\n', 'y\n']);
    const out = { text: '', write(chunk: string) { this.text += chunk; return true; } };
    const code = await guidedInit(dir, answers, out as unknown as NodeJS.WritableStream);
    assert.ok(out.text.includes('from ' + dir));
    assert.match(out.text, /npx @bdbrown4\/agentgate check/);
    assert.doesNotMatch(out.text, /npx agentgate /);
    assert.equal(code, 0);
    assert.match(out.text, /Created .*agentgate\.config\.ts/);

    const file = join(dir, 'agentgate.config.ts');
    const config = await readFile(file, 'utf8');
    assert.match(config, /name: 'Mentor Kitchen Supply'/);
    assert.match(config, /name: 'echo'/);
    assert.match(config, /required: false/);
    assert.match(config, /requireExplicitPolicy: true/);
    assert.match(config, /public: true/);
    assert.match(config, /skills: \[\{ id: 'main'/, 'the A2A skill is included when asked for');
    await writeFile(file, config.replace("'@bdbrown4/agentgate'", `'${localIndex}'`), 'utf8');

    const checked = await withStdout(() => main(['check', dir]));
    assert.equal(checked.code, 0);
    assert.match(checked.out, /No problems found/);

    // A second guided run never overwrites the first config.
    const again = Readable.from(['x\n']);
    const out2 = { text: '', write(chunk: string) { this.text += chunk; return true; } };
    assert.equal(await guidedInit(dir, again, out2 as unknown as NodeJS.WritableStream), 1);
    assert.match(await readFile(file, 'utf8'), /Mentor Kitchen Supply/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('guided setup takes the defaults on empty answers', async () => {
  const { Readable } = await import('node:stream');
  const { guidedInit } = await import('../src/cli.ts');
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-guided-'));
  try {
    const out = { text: '', write(chunk: string) { this.text += chunk; return true; } };
    assert.equal(await guidedInit(dir, Readable.from(['\n']), out as unknown as NodeJS.WritableStream), 0);
    const config = await readFile(join(dir, 'agentgate.config.ts'), 'utf8');
    assert.match(config, /name: 'My Company'/);
    assert.match(config, /url: 'https:\/\/example\.com'/);
    assert.match(config, /name: 'search_products'/, 'the catalog tool is the default');
    assert.match(config, /required: true/);
    assert.match(config, /AGENT_API_KEY/);
    assert.match(config, /requireExplicitPolicy: true/);
    assert.match(config, /name: 'search_products',\s*scopes: \['starter:read'\]/);
    assert.doesNotMatch(config, /public: true|\['\*'\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a protected guided starter needs AGENT_API_KEY and passes check once configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-guided-'));
  try {
    const config = renderGuidedConfig({
      name: 'Shop', url: 'https://shop.example', description: 'Example',
      requireKey: true, starterTool: 'echo', a2aSkill: false,
    }).replace("'@bdbrown4/agentgate'", `'${localIndex}'`);
    const file = join(dir, 'agentgate.config.ts');
    // Exercise both branches without reading or modifying the developer's environment.
    await writeFile(file, config.replace('process.env.AGENT_API_KEY', 'undefined'));
    await assert.rejects(import(pathToFileURL(file).href + '?unset'), /Set AGENT_API_KEY/);
    await writeFile(file, config.replace('process.env.AGENT_API_KEY', "'example-only'"));
    const { code, out } = await withStdout(() => main(['check', dir]));
    assert.equal(code, 0);
    assert.match(out, /echo \(scopes: starter:read\)/);
    assert.doesNotMatch(out, /example-only|warning/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two guided runs racing on one directory: one config, no silent overwrite', async () => {
  const { Readable } = await import('node:stream');
  const { guidedInit } = await import('../src/cli.ts');
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-guided-race-'));
  const sink = () => { const out = { text: '', write(chunk: string) { this.text += chunk; return true; } }; return out; };
  try {
    const answers = (name: string) => Readable.from([`${name}\n`, 'https://race.example\n', '\n', 'n\n', 'none\n', 'n\n']);
    const first = sink(); const second = sink();
    const codes = await Promise.all([
      guidedInit(dir, answers('First Shop'), first as unknown as NodeJS.WritableStream),
      guidedInit(dir, answers('Second Shop'), second as unknown as NodeJS.WritableStream),
    ]);
    assert.deepEqual(codes.sort(), [0, 1], 'exactly one run wins');
    const config = await readFile(join(dir, 'agentgate.config.ts'), 'utf8');
    const winner = config.includes('First Shop') ? 'First Shop' : 'Second Shop';
    assert.match(config, new RegExp(`name: '${winner}'`));
    assert.match(first.text + second.text, new RegExp(`site        ${winner}`), 'the created config is announced by the winner');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('guided setup keeps quotes and backslashes in an answer', async () => {
  const { Readable } = await import('node:stream');
  const { guidedInit } = await import('../src/cli.ts');
  const dir = await mkdtemp(join(tmpdir(), 'agentgate-guided-'));
  try {
    const name = `Ben's ${String.fromCharCode(92)} backslash`;
    const answers = Readable.from([`${name}\n`, 'https://kitchen.example\n', 'Tea for O\'Neill\n', 'n\n', 'echo\n', 'n\n']);
    const out = { text: '', write(chunk: string) { this.text += chunk; return true; } };
    assert.equal(await guidedInit(dir, answers, out as unknown as NodeJS.WritableStream), 0);
    const file = join(dir, 'agentgate.config.ts');
    const config = (await readFile(file, 'utf8')).replace("'@bdbrown4/agentgate'", `'${localIndex}'`);
    await writeFile(file, config, 'utf8');
    // It must load, and the answer must come back exactly as given.
    const loaded = await import(pathToFileURL(file).href);
    assert.equal(loaded.gateway.options.site.name, name);
    assert.equal(loaded.gateway.options.site.description, "Tea for O'Neill");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
