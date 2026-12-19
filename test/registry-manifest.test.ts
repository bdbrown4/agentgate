import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway } from '../src/gateway.ts';
import { buildMcpConnectionCard, buildMcpServerCard } from '../src/surfaces/ai-catalog.ts';
import {
  buildRegistryManifest, isRegistryName, REGISTRY_SCHEMA_URL, validateRegistryManifest,
} from '../src/registry-manifest.ts';

const gateway = createAgentGateway({
  site: { name: 'Bakery', url: 'https://shop.example.com', description: 'Browse the bakery menu.' },
  basePath: '/bread',
  mcp: { serverInfo: { name: 'com.example/storefront', version: '1.0.0' } },
});
const card = {
  ...buildMcpConnectionCard(gateway),
  title: 'Bakery',
  websiteUrl: 'https://shop.example.com/agents',
  icons: [{ src: 'https://shop.example.com/icon.png', mimeType: 'image/png', sizes: ['48x48'], theme: 'dark' }],
};
const endpoint = { type: 'streamable-http', url: 'https://shop.example.com/bread/mcp' };

test('a connection card exports only public registry fields, preserving server version and mount', () => {
  const listing = buildRegistryManifest(card);
  assert.deepEqual(listing, {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: 'com.example/storefront', title: 'Bakery', description: 'Browse the bakery menu.',
    version: '1.0.0', remotes: [endpoint], websiteUrl: card.websiteUrl, icons: card.icons,
  });
  assert.equal(validateRegistryManifest(listing), null);
  assert.notEqual(listing.icons?.[0], card.icons[0]);
  assert.notEqual(listing.icons?.[0].sizes, card.icons[0].sizes);
  assert.throws(() => buildRegistryManifest(buildMcpServerCard(gateway)), TypeError);
  assert.throws(() => buildRegistryManifest(listing), /connection card/);
  assert.ok(validateRegistryManifest(card));
});

test('mixed streamable and legacy SSE endpoints are preserved, with no partial exports', () => {
  const sse = { type: 'sse', url: 'https://old.example.com/sse' };
  const both = buildRegistryManifest({ ...card, remotes: [endpoint, sse] });
  assert.deepEqual(both.remotes, [endpoint, sse]);
  assert.equal(validateRegistryManifest(both), null);
  for (const invalid of [
    null, { ...card, remotes: [] }, { ...card, remotes: [sse] }, { ...card, remotes: [endpoint, endpoint] },
    { ...card, remotes: [endpoint, { type: 'stdio' }] }, { ...card, packages: [] },
    { ...card, remotes: [endpoint, { ...sse, headers: [{ name: 'Authorization', value: 'do-not-print' }] }] },
    { ...card, remotes: [{ ...endpoint, variables: { region: { default: 'do-not-print' } } }] },
    { ...card, transport: { ...endpoint, headers: [] } }, { ...card, _meta: { token: 'do-not-print' } },
    { ...card, icons: [{ ...card.icons[0], secret: 'do-not-print' }] },
    { ...card, 'do-not-print': 'sensitive' },
  ]) {
    assert.throws(() => buildRegistryManifest(invalid), error =>
      error instanceof TypeError && !error.message.includes('do-not-print'));
  }
});

test('registry names and specific versions are required, including for hand-edited manifests', () => {
  const listing = buildRegistryManifest(card);
  assert.ok(isRegistryName('io.github.my-user/weather.v1'));
  for (const name of [undefined, 7, '', 'shop', 'localhost/shop', 'com.example/x', 'com.example/..', 'com.example/ab/other',
    'com.bad domain/store', 'com..example/store', 'com.example/shop?', 'com.example/' + 'x'.repeat(190)]) {
    assert.equal(isRegistryName(name), false);
    assert.match(validateRegistryManifest({ ...listing, name })!, /name/);
  }
  for (const version of [null, '', 'latest', '^1.0', '1.x', '*', '~2.0', '2.0.0 - 3.0.0', 'x'.repeat(256)]) {
    assert.match(validateRegistryManifest({ ...listing, version })!, /version/);
  }
  assert.equal(validateRegistryManifest({ ...listing, version: '2.0.0-rc.1+test' }), null);
  assert.equal(validateRegistryManifest({ ...listing, description: '🥖'.repeat(100) }), null);
  for (const field of [
    { $schema: REGISTRY_SCHEMA_URL + '/wrong' }, { description: 'a'.repeat(101) }, { title: 'A\nB' },
    { icons: [{ src: card.icons[0].src, sizes: ['big'] }] }, { icons: [{ ...card.icons[0], mimeType: 'text/plain' }] },
    { remotes: [{ ...endpoint, supportedProtocolVersions: [] }] }, { remotes: [{ ...endpoint, headers: [] }] },
    { packages: [] }, { tools: [] }, { capabilities: {} },
  ]) assert.ok(validateRegistryManifest({ ...listing, ...field }));
});

test('remote, website and icon URLs must use concrete public HTTPS names without embedded secrets', () => {
  const listing = buildRegistryManifest(card);
  for (const url of [
    'file:///private', 'http://example.com', 'https://localhost/mcp', 'https://printer.local/mcp',
    'https://corp/mcp', 'https://127.0.0.1/mcp', 'https://[::1]/mcp', 'https://shop.internal/mcp',
    'https://{tenant}.example.com', 'https://example.com/mcp/{id}', 'https://example.com/%7Bid%7D',
    'https://shop.example.com/catalog?token=do-not-print', 'https://do-not-print@example.com/',
    'https://shop.example.com/#do-not-print', 'https://example.com:70000', 'https://shop.example.com bad/',
  ]) {
    for (const prop of [{ remotes: [{ ...endpoint, url }] }, { websiteUrl: url }, { icons: [{ src: url }] }]) {
      const reason = validateRegistryManifest({ ...listing, ...prop });
      assert.match(reason!, /HTTPS/);
      assert.doesNotMatch(reason!, /do-not-print/);
    }
  }
});

test('oversized listings and too many hostnames are refused before publication', () => {
  const listing = buildRegistryManifest(card);
  const remotes = Array.from({ length: 33 }, (_, n) => ({ ...endpoint, url: 'https://r' + n + '.example.com/mcp' }));
  assert.match(validateRegistryManifest({ ...listing, remotes })!, /32-host/);
  const icons = Array.from({ length: 1000 }, () => ({ src: 'https://example.com/' + 'i'.repeat(200) }));
  assert.match(validateRegistryManifest({ ...listing, icons })!, /128 KiB/);
});
