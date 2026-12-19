import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { serve } from './server.mjs';

test('built Doctor checks the hosted shop from its subpath with no business calls', async t => {
  const { server, url } = await serve();
  t.after(() => new Promise(resolve => server.close(resolve)));
  const requests = [];
  server.on('request', req => requests.push([req.method, req.url]));
  const cli = fileURLToPath(new URL('../bin/agentgate.js', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, 'doctor', url + 'demo/', '--storefront', '--disable', 'mcp,a2a,guides', '--json',
  ]);
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.checks.find(check => check.id === 'discovery.ai-catalog').discoverySource, 'body-link');
  assert.equal(report.toolCalls, 0);
  assert.equal(report.handshake, undefined);
  const shop = report.checks.filter(check => check.id.startsWith('storefront.'));
  assert.equal(shop.length, 6);
  for (const check of shop) assert.equal(check.status, 'pass', JSON.stringify(check));
  assert.match(shop.find(check => check.id === 'storefront.markdown').observed, /^12\/12 /);
  const base = new URL(url).pathname + 'demo/';
  const seen = new Set(requests.map(([method, path]) => {
    assert.equal(method, 'GET');
    assert.ok(path.startsWith(base), path);
    return path.slice(base.length);
  }));
  assert.deepEqual(seen, new Set(['', 'llms.txt', 'ai-catalog.json', 'catalog.md']));
});
