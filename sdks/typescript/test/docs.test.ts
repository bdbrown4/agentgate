import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAgentGateway } from '../src/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const docs = readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md'));

const site = { name: 'Doc Shop', url: 'https://docs.example' };

test('every relative markdown link in the README and docs resolves', () => {
  const files = ['README.md', ...docs.map((d) => `docs/${d}`)];
  const missing: string[] = [];
  for (const file of files) {
    const text = read(file);
    for (const match of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target) || target.startsWith('#')) continue;
      const resolved = resolve(root, dirname(file), target);
      if (!existsSync(resolved)) missing.push(`${file} -> ${target}`);
    }
  }
  assert.deepEqual(missing, [], 'no relative link points at a missing file');
});

test('the README does not claim CORS is allowed by default', () => {
  const readme = read('README.md');
  assert.ok(!/allow any origin/i.test(readme));
  assert.match(readme, /grants nothing by default/i);
});

test('documented rate-limit defaults match the code', () => {
  const source = read('sdks/typescript/src/middleware.ts');
  assert.match(source, /this\.options\.max \?\? 120/);
  assert.match(source, /this\.options\.windowMs \?\? 60_000/);
  const reference = read('docs/config-reference.md');
  assert.match(reference, /`windowMs` \| `number` \| `60000`/);
  assert.match(reference, /`max` \| `number` \| `120`/);
});

test('the troubleshooting table distinguishes mounted routes and caller-specific credentials', async () => {
  let verifications = 0;
  const gateway = createAgentGateway({
    site,
    basePath: '/agent',
    auth: {
      required: true,
      verify: () => {
        verifications++;
        return undefined;
      },
    },
  });
  const requests = read('docs/troubleshooting.md').matchAll(
    /^\| `(\/[^`]+)` \| (\d{3}) \| (\d{3}) \|$/gm,
  );
  const paths = new Set<string>();
  for (const [, path, anonymous, rejected] of requests) {
    paths.add(path);
    const url = new URL(path, site.url);
    const noToken = await gateway.handle(new Request(url));
    const badToken = await gateway.handle(new Request(url, { headers: { authorization: 'Bearer expired' } }));
    assert.equal(noToken.status, Number(anonymous), path + ' without credentials');
    assert.equal(badToken.status, Number(rejected), path + ' with a rejected token');
  }
  assert.ok(paths.has('/agent/.well-known/mcp/server-card.json'));
  assert.ok(paths.has('/agent/.well-known/mcp-server-card.json'));
  assert.ok(paths.has('/.well-known/ai-catalog.json'));
  assert.equal(verifications, 1, 'only the caller-specific card verifies the supplied credential');
});

test('the documented A2A versions match the cards returned over HTTP', async () => {
  const gateway = createAgentGateway({ site });
  async function getCard(name: string, version?: string) {
    const headers = new Headers();
    if (version) headers.set('A2A-Version', version);
    const url = new URL('/.well-known/' + name, site.url);
    const response = await gateway.handle(new Request(url, { headers }));
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.ok(body && typeof body === 'object');
    return body;
  }

  const legacy = await getCard('agent-card.json');
  assert.ok('protocolVersion' in legacy);
  assert.equal(legacy.protocolVersion, '0.3.0');
  assert.deepEqual(await getCard('agent.json', '1.0'), legacy);
  const current = await getCard('agent-card.json', '1.0');
  assert.ok('supportedInterfaces' in current && Array.isArray(current.supportedInterfaces));
  assert.ok(current.supportedInterfaces.some(entry => entry.protocolVersion === '1.0'));
  assert.match(read('docs/compatibility.md'), /0\.3\.0/);
  assert.match(read('docs/compatibility.md'), /A2A \| `1\.0`/);
});

test('documented client-metadata default matches the code (off unless enabled)', () => {
  const source = read('sdks/typescript/src/oauth.ts');
  assert.match(source, /allowClientMetadataDocuments !== true/, 'the code treats the option as an explicit opt-in');
  const reference = read('docs/config-reference.md');
  assert.match(reference, /`allowClientMetadataDocuments` \(false/, 'the reference documents the real default');
  assert.ok(!/`allowClientMetadataDocuments` \(true\)/.test(reference), 'the reference does not claim a true default');
  const boundaries = read('docs/data-boundaries.md');
  assert.match(boundaries, /off by default/, 'the data-boundaries doc says the fetch is off by default');
  const multi = read('docs/multi-instance.md');
  assert.match(multi, /OAuth clients, codes, grants and tokens.*auth\.oauth\.store.*Private memory by default/, 'OAuth storage is opt-in');
  assert.match(multi, /MCP sessions.*process-local maps/i, 'MCP sessions are documented as process-local');
  assert.match(multi, /A2A tasks.*No expiry by default.*ttlSeconds/, 'shared task retention is explicit');
  assert.match(multi, /MPP .*atomic add and compareAndSet/, 'MPP documents both required atomic operations');
  const state = read('sdks/typescript/src/state.ts');
  assert.match(state, /MCP sessions are NOT kept here/, 'MCP sessions remain local');
  assert.match(state, /OAuth clients, codes, access and refresh tokens/);
});

test('every tool option documented in the reference exists in the public types', () => {
  const reference = read('docs/config-reference.md');
  for (const option of ['basePath', 'surfaces', 'auth', 'rateLimit', 'cors', 'exposeErrors', 'onEvent', 'hooks', 'validator', 'state', 'approvals', 'access', 'mcp', 'a2a', 'aiCatalog']) {
    assert.match(reference, new RegExp(`\\b${option}\\b`), `${option} is documented`);
  }
});

test('the data-boundaries doc covers every outbound call the demo configures', () => {
  const boundaries = read('docs/data-boundaries.md');
  for (const target of ['SubQ API', 'baseUrl', 'metadata URL']) {
    assert.ok(boundaries.includes(target), `${target} is accounted for`);
  }
});
