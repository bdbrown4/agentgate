import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { startDoctorSite } from './fixtures/doctor-site.ts';
import { createAgentGateway, buildMcpConnectionCard } from '../src/index.ts';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

// Vendored copy of the official MCP Server Card schema
// (https://raw.githubusercontent.com/modelcontextprotocol/ext-server-card/main/schema.json),
// pinned by digest: the test never touches the network, and it fails loudly if
// the fixture ever drifts from the revision this release was reviewed against.
const PINNED_SCHEMA_SHA256 = '8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128';
const SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

const schemaBytes = readFileSync(new URL('./fixtures/server-card.schema.json', import.meta.url));
const schema = JSON.parse(schemaBytes.toString('utf8'));

function validateCard(card: unknown): { valid: boolean; errors: string } {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile({ ...schema, $ref: '#/$defs/ServerCard' });
  const valid = validate(card) as boolean;
  return { valid, errors: JSON.stringify(validate.errors, null, 1) };
}

function assertValid(card: unknown): asserts card is any {
  const { valid, errors } = validateCard(card);
  assert.equal(valid, true, errors);
}

async function httpCard(baseUrl: string): Promise<any> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/mcp/server-card`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/mcp-server-card\+json/);
  return res.json();
}

test('the vendored Server Card schema is the pinned revision', () => {
  assert.equal(createHash('sha256').update(schemaBytes).digest('hex'), PINNED_SCHEMA_SHA256);
});

test('GET /mcp/server-card validates against the official schema at the root mount', async () => {
  const site = await startDoctorSite();
  try {
    const card = await httpCard(site.url);
    assertValid(card);
    assert.equal(card.$schema, SCHEMA_URL);
    assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, 'namespaced name');
    assert.deepEqual(card.remotes.map((remote: any) => remote.type), ['streamable-http']);
    assert.equal(card.remotes[0].url, `${site.origin}/mcp`);
    assert.ok(card.remotes[0].supportedProtocolVersions.includes(card.protocolVersion));
  } finally {
    await site.close();
  }
});

test('GET /mcp/server-card validates against the official schema under a base path', async () => {
  const site = await startDoctorSite({ basePath: '/gateway' });
  try {
    const card = await httpCard(site.url);
    assertValid(card);
    assert.equal(card.remotes[0].url, `${site.origin}/gateway/mcp`, 'the remote URL keeps the mount');
    assert.equal(card.transport.url, `${site.origin}/gateway/mcp`, 'the legacy transport keeps it too');
  } finally {
    await site.close();
  }
});

test('an explicit server identity is kept as the card name and version', async () => {
  const site = await startDoctorSite({ mcpServerInfo: { name: 'com.example/shop', version: '9.9.9' } });
  try {
    const card = await httpCard(site.url);
    assertValid(card);
    assert.equal(card.name, 'com.example/shop');
    assert.equal(card.version, '9.9.9');
  } finally {
    await site.close();
  }
});

test('the description limit preserves complete Unicode code points', () => {
  const expected = 'a'.repeat(99) + '🥞';
  const gw = createAgentGateway({
    site: { name: 'Kitchen', url: 'https://kitchen.example', description: expected + ' after' },
  });
  const card = buildMcpConnectionCard(gw);
  assertValid(card);
  assert.equal(card.description, expected);
  assert.equal(Array.from(card.description as string).length, 100);
});

test('ordinary site defaults still produce a conforming card', () => {
  const gw = createAgentGateway({
    site: { name: 'Kitchen', url: 'https://kitchen.example', description: `${'A kitchen gateway. '.repeat(10)}` },
    mcp: { tools: [] },
  });
  const card = buildMcpConnectionCard(gw);
  assertValid(card);
  assert.equal(card.name, 'example.kitchen/kitchen');
  assert.ok((card.description as string).length <= 100, 'the schema caps the description at 100 characters');
});
