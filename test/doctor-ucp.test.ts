import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSite, type DoctorOptions } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';
import { ucpProfileCheck } from '../src/doctor-ucp.ts';
import { profile } from '../src/ucp/profiles.ts';

const path = '/.well-known/ucp';
const version = '2026-08-25';
const service = { version, transport: 'rest', endpoint: 'https://orders.example/private-endpoint' };
const capability = { version: '2026-04-08', schema: 'https://ucp.dev/schemas/shopping/catalog.json' };
const ucp = {
  version,
  supported_versions: { '2026-04-08': 'https://merchant.example/old-profile' },
  services: { 'dev.ucp.shopping': [service] },
  capabilities: { 'dev.ucp.shopping.catalog': [capability] },
  payment_handlers: {},
};

async function probe(options: DoctorOptions, response?: { body?: string; type?: string; status?: number; redirect?: string },
  advertised: boolean | 'catalog' = false) {
  const requests: string[] = [];
  const reads: Record<string, unknown>[] = [];
  const site = await startDoctorSite({
    frontDoor: true, basePath: '/shop',
    onRequest(req, res) {
      requests.push(req.method + ' ' + req.url);
      if (advertised === 'catalog' && req.url?.endsWith('/.well-known/ai-catalog.json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ entries: [{ type: 'application/json', url: path }] }));
      }
      if (advertised === true && req.url === '/shop' && req.headers.accept !== 'text/markdown') {
        res.writeHead(200, { 'content-type': 'text/html', link: '</.well-known/ucp>; rel="service-desc"' });
        res.end('<html><head></head><body>Shop</body></html>');
      }
      if (req.url !== path) return;
      reads.push(req.headers);
      if (!response) return;
      if (response.redirect) res.setHeader('location', response.redirect);
      res.writeHead(response.status ?? 200, { 'content-type': response.type ?? 'application/json; charset=utf-8' });
      res.end(response.body);
    },
  });
  try {
    const report = await probeSite(site.url, options);
    assert.equal(site.toolCalls, 0);
    assert.equal(report.toolCalls, 0);
    return { check: report.checks.find(c => c.id === 'front-door.ucp'), report, requests, reads };
  } finally { await site.close(); }
}

test('UCP discovery uses one anonymous root GET, even from a subpath with caller credentials', async () => {
  const { report, check, requests, reads } = await probe({
    frontDoor: true, allowCrossOrigin: true, headers: { authorization: 'Bearer fixture-key', cookie: 'private' },
  }, { body: JSON.stringify({ ucp }) });
  assert.equal(check?.status, 'pass');
  assert.match(check.observed!, /2026-08-25.*declarations: 1.*rest/);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].accept, 'application/json');
  assert.equal(reads[0].authorization, undefined);
  assert.equal(reads[0].cookie, undefined);
  assert.deepEqual(requests.filter(r => r.includes('/.well-known/ucp')), ['GET ' + path]);
  assert.doesNotMatch(JSON.stringify(report), /merchant\.example|private-endpoint|old-profile|ucp\.dev/);
});

test('a profile linked in the catalog still gets a single anonymous read and fails if missing', async () => {
  const { check, reads } = await probe({
    frontDoor: true, headers: { authorization: 'Bearer fixture-key' },
  }, { status: 404 }, 'catalog');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].authorization, undefined);
  assert.equal(check?.status, 'fail');
});

test('an SDK business profile can use HTTP only on the inspected loopback origin', () => {
  const origin = 'http://localhost:8400';
  const body = JSON.stringify(profile(['catalog.search', 'catalog.lookup'], origin));
  const response = { status: 200, contentType: 'application/json', body };
  const local = ucpProfileCheck({ ...response, url: origin + path }, false);
  assert.equal(local.status, 'pass');
  assert.match(local.observed!, /declarations: 2.*mcp, rest/);
  assert.equal(ucpProfileCheck({ ...response, url: 'https://merchant.example' + path }, false).status, 'fail');
});

test('the UCP probe is optional, skips absence and SPA fallbacks, and respects --disable ucp', async () => {
  for (const options of [{}, { frontDoor: true, disabledSurfaces: ['ucp'] }] as DoctorOptions[]) {
    assert.equal((await probe(options)).reads.length, 0);
  }
  for (const response of [{ status: 404 }, { type: 'text/html', body: '<html></html>' }]) {
    const { check, report } = await probe({ frontDoor: true }, response);
    assert.equal(check?.status, 'skip');
    assert.equal(report.ok, true);
    assert.equal(report.summary.warn, 0);
  }
});

test('an advertised broken profile fails, without following redirects even with --allow-cross-origin', async () => {
  for (const response of [{ status: 404 }, { body: 'not JSON' }, { type: 'text/html', body: '<html></html>' },
    { status: 302, redirect: '/must-not-follow' }, { status: 307, redirect: 'https://external.invalid/must-not-follow' }]) {
    const { check, requests } = await probe({ frontDoor: true, allowCrossOrigin: true }, response, true);
    assert.equal(check?.status, 'fail');
    if (response.redirect) assert.match(check.observed!, /^HTTP 30/);
    assert.ok(!requests.some(r => r.includes('must-not-follow')));
  }
});

const inspect = (body: unknown) => ucpProfileCheck({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }, false);

test('Doctor distinguishes the April and August business profile shapes and warns on other revisions', () => {
  const capabilities = { 'dev.ucp.shopping.catalog': [{ version: '2026-04-08' }] };
  const april = { version: '2026-04-08', capabilities, services: ucp.services, payment_handlers: {} };
  assert.equal(inspect({ ucp: april }).status, 'pass');
  assert.equal(inspect({ ucp: { ...ucp, capabilities } }).status, 'fail');
  assert.equal(inspect({ ucp: { version: '2026-01-23' } }).status, 'warn');
  assert.equal(inspect({ ucp: { ...ucp, services: { 'dev.ucp.shopping': [
    service, { version, transport: 'embedded' }, { ...service, transport: 'mcp' }, { ...service, transport: 'a2a' },
  ] } } }).status, 'pass');
});

test('bad registries, schema authorities, transport bindings and key material fail without reflecting data', () => {
  const bad = [
    { version: '2026-02-30' }, { payment_handlers: undefined }, { services: [] },
    { services: { 'dev.ucp.shopping': [{ version, transport: 'rest' }] } },
    { services: { 'dev.ucp.shopping': [{ ...service, transport: 'custom' }] } },
    { services: { 'dev.ucp.shopping': [{ ...service, endpoint: 'https://private-text@shop.example/' }] } },
    { capabilities: { 'invalid name': [capability] } },
    { capabilities: { 'dev.ucp.shopping.catalog': capability } },
    { capabilities: { 'dev.ucp.shopping.catalog': [{ ...capability, schema: 'https://ucp.dev.private-text.example/schema' }] } },
    { capabilities: { 'dev.ucp.shopping.catalog': [{ ...capability, extends: [] }] } },
    { supported_versions: { '2026-08-25': 'https://shop.example/older' } },
    { payment_handlers: { 'dev.ucp.handler': [{ version }] } },
  ];
  for (const values of bad) {
    const check = inspect({ ucp: { ...ucp, ...values } });
    assert.equal(check.status, 'fail', JSON.stringify(values));
    assert.doesNotMatch(JSON.stringify(check), /private-text/);
  }
  for (const field of ['keys', 'signing_keys']) {
    const check = inspect({ ucp, [field]: [{ kid: 'test', kty: 'OKP', crv: 'Ed25519', x: 'id', d: 'private-text' }] });
    assert.equal(check.status, 'fail');
    assert.doesNotMatch(JSON.stringify(check), /private-text/);
  }
});
