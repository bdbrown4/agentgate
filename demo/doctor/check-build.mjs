// Exercise the generated entry in-process. No website is contacted.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import app from './out/doctor/api/index.js';

const origin = 'https://doctor.example';
const pages = 'https://bdbrown4.github.io';
const landing = await app.fetch(new Request(origin + '/'));
assert.equal(landing.status, 302);
assert.equal(landing.headers.get('location'), pages + '/agentgate/doctor/');
const health = await app.fetch(new Request(origin + '/health'));
assert.equal(health.status, 200);
assert.equal((await health.json()).ok, true);
const preflight = await app.fetch(new Request(origin + '/check', {
  method: 'OPTIONS',
  headers: { origin: pages, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
}));
assert.equal(preflight.status, 204);
assert.equal(preflight.headers.get('access-control-allow-origin'), pages);
assert.deepEqual(readdirSync(new URL('out/doctor/public/', import.meta.url)), ['robots.txt']);
const service = readdirSync(new URL('out/doctor/', import.meta.url), { recursive: true })
  .map(file => file.replaceAll('\\', '/'));
assert.ok(service.includes('sdks/typescript/src/doctor.js'), 'Missing the compiled Doctor engine');
assert.deepEqual(service.filter(file => /(?:^|\/)(?:cli\.js$|doctor-cases\.js$|doctor-stdio)/.test(file)), [],
  'CLI, local case files and stdio support must stay out of the hosted service');
console.log('PASS hosted Doctor deployment entry, health check, Pages preflight and static file isolation.');
