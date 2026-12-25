import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { probeSite } from '../src/doctor.ts';
import { publicLookup } from '../src/public-https.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

// The selected site runs on loopback. Intercept all HTTPS requests at the
// socket boundary so no public site, DNS service or business tool is used.
function capture(t: TestContext, redirect?: string) {
  const requests: { options: https.RequestOptions; method?: string }[] = [];
  t.mock.method(https, 'request', (options: https.RequestOptions, reply: (stream: PassThrough) => void) => {
    return Object.assign(new EventEmitter(), {
      end(body?: string) {
        const message = body ? JSON.parse(body) : undefined;
        requests.push({ options, method: message?.method });
        const response = Object.assign(new PassThrough(), {
          statusCode: redirect ? 302 : 200,
          rawHeaders: redirect ? ['Location', redirect] : ['Content-Type', 'application/json'],
        });
        reply(response);
        if (redirect) return;
        const result = message?.method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } :
          { tools: [{ name: 'list_orders', inputSchema: { type: 'object' } }], ttlMs: 0, cacheScope: 'private' };
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message?.id, result }));
      },
    });
  });
  return requests;
}

test('cross-origin Doctor GETs and MCP handshakes use public sockets without site credentials', async t => {
  const requests = capture(t);
  const site = await startDoctorSite({
    mcpHomepageLink: false,
    mcpCard: { layout: 'remotes', remoteUrl: 'https://inventory.example/mcp' },
  });
  t.after(site.close);
  const result = await probeSite(site.url, {
    allowCrossOrigin: true, headers: { 'x-local-only': 'fixture-header' },
  });
  assert.equal(result.handshake?.method, 'server/discover');
  assert.deepEqual(result.tools.listed, ['list_orders']);
  assert.deepEqual(requests.map(r => r.method ?? r.options.method), ['GET', 'server/discover', 'tools/list']);
  for (const { options } of requests) {
    assert.equal(options.hostname, 'inventory.example');
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.rejectUnauthorized, true);
    assert.doesNotMatch(JSON.stringify(options.headers), /x-local-only|fixture-header/);
  }
  assert.equal(site.toolCalls, 0);
});

test('every redirect hop and direct remote checks literal addresses before dispatch', async t => {
  const requests = capture(t, 'https://127.0.0.1/guide');
  const site = await startDoctorSite({
    mcpHomepageLink: false,
    mcpCard: { layout: 'remotes', remoteUrl: 'https://[::1]/mcp' },
    onRequest(req, res) {
      if (req.url === '/agents.md') {
        res.writeHead(302, { location: 'https://reader.example/guide' });
        res.end();
      }
    },
  });
  t.after(site.close);
  const result = await probeSite(site.url, { allowCrossOrigin: true });
  for (const id of ['fetch.guides.agents-md', 'mcp.handshake']) {
    const check = result.checks.find(c => c.id === id);
    assert.equal(check?.status, 'fail');
    assert.match(check?.observed ?? '', /public HTTPS/);
  }
  assert.ok(requests.length);
  assert.ok(requests.every(({ options }) => options.hostname === 'reader.example' && options.method === 'GET'));
  assert.equal(site.toolCalls, 0);
});
