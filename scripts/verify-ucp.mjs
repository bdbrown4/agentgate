// Development-only interoperability check. Prime the schema cache explicitly:
//   node --experimental-strip-types scripts/verify-ucp.mjs --fetch
// Repeat without --fetch for offline runs. No commerce service is contacted.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createUcpGateway, ucpCatalogPlatform, UCP_VERSION } from '../sdks/typescript/src/ucp/index.ts';
import { profile as platformProfile } from '../sdks/typescript/src/ucp/profiles.ts';

const revision = '2026-08-25';
assert.equal(UCP_VERSION, revision, 'Review the schema snapshot when the SDK revision changes');
const digest = 'dffc6da280efa0ae91885878124c121ca6e3f3afdf2016e6010030ad30d54c8a';
const root = 'https://ucp.dev/' + revision + '/schemas/';
const cache = process.env.AGENTGATE_UCP_CACHE
  ? resolve(process.env.AGENTGATE_UCP_CACHE)
  : fileURLToPath(new URL('../node_modules/.cache/agentgate/ucp-' + revision + '.json', import.meta.url));
const profile = root + 'profile.json';
const search = root + 'shopping/catalog_search.json';
const lookup = root + 'shopping/catalog_lookup.json';
const commerceSchemas = {
  cart: root + 'shopping/cart.json',
  checkout: root + 'shopping/checkout.json',
  order: root + 'shopping/order.json',
};

// Only fetch the pinned UCP revision and its schema dependencies. Never
// resolve links from an SDK response or through Ajv's network loader.
async function snapshot() {
  const pending = new Set([profile, search, lookup, ...Object.values(commerceSchemas)]);
  const schemas = new Map();
  while (pending.size) {
    const batch = [...pending].slice(0, 6);
    await Promise.all(batch.map(async (url) => {
      assert(url.startsWith(root) && /^[a-z0-9_/-]+\.json$/.test(url.slice(root.length)), 'Unexpected UCP $ref ' + url);
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      assert.equal(response.status, 200, 'HTTP ' + response.status + ' at ' + url);
      const text = await response.text();
      assert(text.length < 512 * 1024, 'Oversized schema ' + url);
      const schema = JSON.parse(text, (key, value) => {
        if (key === '$ref') pending.add(new URL(value, url).href.split('#')[0]);
        return value;
      });
      assert.equal(schema.$id, url);
      schemas.set(url, schema);
    }));
    for (const url of schemas.keys()) pending.delete(url);
    assert(schemas.size + pending.size <= 150, 'Unexpected UCP dependency count');
  }
  return JSON.stringify([...schemas.keys()].sort().map(key => schemas.get(key)));
}

const online = process.argv.includes('--fetch');
const source = online ? await snapshot() : await readFile(cache, 'utf8').catch(error => {
  if (error.code === 'ENOENT') throw new Error('Missing UCP snapshot. Run with --fetch once to populate the cache.');
  throw error;
});
// Check the full graph before handing any schema to the code-generating validator.
assert.equal(createHash('sha256').update(source).digest('hex'), digest, 'UCP schema snapshot changed, review before updating');
if (online) {
  await mkdir(dirname(cache), { recursive: true });
  await writeFile(cache, source);
}
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const schemas = JSON.parse(source);
for (const schema of schemas) ajv.addSchema(schema);
console.log('UCP', revision, schemas.length, 'pinned schemas loaded');

function check(uri, value) {
  const validate = ajv.getSchema(uri);
  assert(validate, 'Missing validator for ' + uri);
  assert(validate(value), uri + '\n' + ajv.errorsText(validate.errors, { separator: '\n' }));
}

const site = 'https://shop.example';
const platformUrl = 'https://consumer.example/.well-known/ucp';
const platform = ucpCatalogPlatform();
const gateway = createUcpGateway({
  site, platforms: { [platformUrl]: platform },
  catalog: () => [{
    id: 'loaf', title: 'Sourdough', description: 'Whole or sliced.', categories: ['Bread'],
    url: site + '/bread', image: site + '/bread.jpg',
    variants: ['Whole', 'Sliced'].map(label => ({
      id: 'loaf-' + label, title: label, options: [{ name: 'Slicing', label }],
      available: label === 'Whole', amount: 1000, currency: 'USD',
    })),
  }],
});
const document = await gateway.handle(new Request(site + '/.well-known/ucp'));
assert.equal(document.status, 200);
check(profile + '#/$defs/business_schema', await document.json());
check(profile + '#/$defs/platform_schema', platform);
console.log('PASS business and platform profiles');

async function post(path, data, headers) {
  const result = await gateway.handle(new Request(site + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json', ...headers },
  }));
  assert.equal(result.status, 200, path);
  return result;
}
const accept = 'application/json, text/event-stream';
const init = await post('/ucp/mcp', {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-ucp', version: '1' } },
}, { accept });
assert.ok((await init.json()).result?.protocolVersion);
const session = init.headers.get('mcp-session-id');
for (const [name, path, schema, input] of [
  ['search_catalog', 'search', search + '#/$defs/search', { query: 'loaf', pagination: { limit: 1 } }],
  ['lookup_catalog', 'lookup', lookup + '#/$defs/lookup', { ids: ['loaf', 'loaf-Sliced'] }],
  ['get_product', 'product', lookup + '#/$defs/get_product', { id: 'loaf', selected: [{ name: 'Slicing', label: 'Whole' }] }],
]) {
  check(schema + '_request', input);
  const rest = await post('/ucp/catalog/' + path, input, {
    'UCP-Agent': 'profile="' + platformUrl + '"', 'Request-Id': randomUUID(),
  });
  const body = await rest.json();
  check(schema + '_response', body);
  assert.equal(body.ucp.status, 'success');
  assert.equal((body.product ?? body.products[0]).id, 'loaf');
  const rpc = await post('/ucp/mcp', {
    jsonrpc: '2.0', id: path, method: 'tools/call',
    params: { name, arguments: { catalog: input, meta: { 'ucp-agent': { profile: platformUrl } } } },
  }, { accept, ...(session && { 'mcp-session-id': session }) });
  const { result, error } = await rpc.json();
  assert.equal(error, undefined, JSON.stringify(error));
  assert.ok(result?.structuredContent && !result.isError, name + ' should return structured content');
  check(schema + '_response', result.structuredContent);
  assert.deepEqual(result.structuredContent, body, name + ' returned different REST and MCP data');
  console.log('PASS', name, 'request, REST response and MCP structured content');
}

// Read synthetic, host-owned resources through the same handlers exercised
// in test/ucp-commerce.test.ts. No persistence, payment or mutation runs.
const line = {
  id: 'line_1', quantity: 2, item: { id: 'loaf:1', title: 'Loaf', price: 500 },
  totals: [{ type: 'subtotal', amount: 1000 }, { type: 'total', amount: 1000 }],
};
const cart = {
  id: 'cart_1', currency: 'USD', line_items: [line], totals: line.totals,
  continue_url: site + '/cart/review',
};
const checkout = {
  ...cart, id: 'check_1', status: 'ready_for_complete',
  links: [{ type: 'terms_of_service', url: site + '/terms' }],
};
const order = {
  id: 'order_1', permalink_url: site + '/orders/1', checkout_id: checkout.id, currency: 'USD', totals: line.totals,
  line_items: [{ ...line, quantity: { total: 2, fulfilled: 2 }, status: 'fulfilled' }],
  fulfillment: { events: [] },
};
const rejectWrite = () => assert.fail('The interoperability fixture is read-only');
const writes = { create: rejectWrite, update: rejectWrite, cancel: rejectWrite };
const fixture = createUcpGateway({
  site, platforms: { [platformUrl]: platformProfile(['cart', 'checkout', 'order']) },
  commerce: {
    authorize: ({ id }) => [cart.id, checkout.id, order.id].includes(id) ? 'fixture' : null,
    executeOnce: rejectWrite, approveCompletion: rejectWrite,
    cart: { ...writes, get: () => cart },
    checkout: { ...writes, get: () => checkout, complete: rejectWrite },
    order: { get: () => order },
  },
});
check(profile + '#/$defs/business_schema', await (await fixture.handle(new Request(site + '/.well-known/ucp'))).json());
for (const [path, id, uri] of [
  ['carts', cart.id, commerceSchemas.cart],
  ['checkout-sessions', checkout.id, commerceSchemas.checkout],
  ['orders', order.id, commerceSchemas.order],
]) {
  const result = await fixture.handle(new Request(site + '/ucp/' + path + '/' + id, {
    headers: { 'UCP-Agent': 'profile="' + platformUrl + '"', 'Request-Id': randomUUID() },
  }));
  assert.equal(result.status, 200, path);
  const body = await result.json();
  assert.equal(body.id, id);
  check(uri, body);
  console.log('PASS', path, 'host response');
}
