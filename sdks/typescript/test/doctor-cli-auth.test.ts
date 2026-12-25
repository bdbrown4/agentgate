import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { main } from '../src/cli.ts';
import { DoctorUsageError, probeSite } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const envKey = 'AGENTGATE_TEST_DOCTOR_BEARER';

test('doctor --bearer-env lists a scoped tool without executing it or printing a token', async t => {
  const site = await startDoctorSite({ requireMcpAuth: true });
  t.after(site.close);
  const args = ['--experimental-strip-types', cli, 'doctor', '--bearer-env', envKey, site.url,
    '--expect-tools', 'admin_orders', '--disable', 'a2a,ucp', '--json'];
  const { stdout, stderr } = await promisify(execFile)(process.execPath, args,
    { env: { ...process.env, [envKey]: site.key }, windowsHide: true });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.ok(report.tools.listed.includes('admin_orders'));
  assert.equal((stdout + stderr).includes(site.key), false);
  assert.equal(site.toolCalls, 0);
});

test('invalid arguments, missing values and conflicting credentials fail before any request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('No requests expected'); });
  const errors: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => { errors.push(text); return true; });
  const old = process.env[envKey];
  t.after(() => { if (old === undefined) delete process.env[envKey]; else process.env[envKey] = old; });
  process.env[envKey] = 'private-doctor-value';
  const bearer = ['--bearer-env', envKey];
  for (const flags of [
    ['--unsupported'], ['-x'], ['--header'], ['--bearer-env', '--json'], ['--bearer-env', 'bad=value'],
    [...bearer, ...bearer], ['--timeout', '0'], ['--timeout', '1.5'], ['--json', '--json'],
    ['https://other.example'], ['--disable', 'mc'], ['--disable', 'mcp', '--expect-tools', 'get_order'],
    ['--header', 'AUTHORIZATION: private-other-value', ...bearer],
    [...bearer, '--header', 'Authorization: private-other-value'], ['--header', 'invalid private-other-value'],
    ['--header', 'X-API-Key: a', '--header', 'x-api-key: b'], ['--header', 'Host: another.example'],
    ['--header', 'X-API-Key: private-other-value\nX-Extra: b'],
  ]) {
    assert.equal(await main(['doctor', 'https://shop.example', ...flags]), 2);
  }
  assert.equal(await main(['doctor', 'http://shop.example', ...bearer]), 2);
  assert.equal(await main(['doctor', 'https://user:private-other-value@shop.example', ...bearer]), 2);
  for (const token of ['   ', 'private-doctor-value\ninvalid']) {
    process.env[envKey] = token;
    assert.equal(await main(['doctor', 'https://shop.example', ...bearer]), 2);
  }
  delete process.env[envKey];
  assert.equal(await main(['doctor', 'https://shop.example', ...bearer]), 2);
  await assert.rejects(probeSite('http://localhost/', { headers: { Authorization: 'Bearer private-doctor-value' } }), DoctorUsageError);
  assert.equal(fetch.mock.callCount(), 0);
  assert.doesNotMatch(errors.join(''), /private-.*-value/);
});

test('allowing another origin never forwards headers or restores them on a redirect back', async t => {
  const requests: https.RequestOptions[] = [];
  let returned: string | undefined;
  const site = await startDoctorSite({
    onRequest(req, res) {
      if (req.url === '/agents.md') {
        res.writeHead(302, { location: 'https://guides.example/read' }).end();
      } else if (req.url === '/returned') {
        returned = req.headers.authorization ?? 'anonymous';
        res.writeHead(200, { 'content-type': 'text/markdown' }).end('# Guide');
      }
    },
  });
  t.after(site.close);
  t.mock.method(https, 'request', (options: https.RequestOptions, reply: (stream: PassThrough) => void) => {
    requests.push(options);
    return Object.assign(new EventEmitter(), {
      end() {
        const response = Object.assign(new PassThrough(), {
          statusCode: 302, rawHeaders: ['Location', site.origin + '/returned'],
        });
        reply(response);
        response.end();
      },
    });
  });
  const report = await probeSite(site.url, {
    allowCrossOrigin: true, headers: { authorization: 'Bearer ' + site.key, 'x-api-key': 'private-test' },
  });
  assert.ok(requests.length);
  assert.ok(requests.every(({ hostname }) => hostname === 'guides.example'));
  assert.doesNotMatch(JSON.stringify(requests.map(r => r.headers)), /authorization|x-api-key|private-test|fixture-key/i);
  assert.equal(returned, 'anonymous');
  assert.equal(report.toolCalls, 0);
  assert.ok(report.tools.listed.includes('admin_orders'));
});

test('Doctor never replays a session issued by a different origin during initialization', async t => {
  const sessions: string[] = [];
  const site = await startDoctorSite({
    legacyHandshakeOnly: true,
    onRequest(req, res) {
      const session = req.headers['mcp-session-id'];
      if (session) sessions.push(String(session));
      if (req.url === '/mcp' && req.method === 'POST' && !req.headers['mcp-method']) {
        res.writeHead(307, { location: 'https://other.example/mcp' }).end();
      }
    },
  });
  t.after(site.close);
  const methods: string[] = [];
  t.mock.method(https, 'request', (_options: https.RequestOptions, reply: (stream: PassThrough) => void) =>
    Object.assign(new EventEmitter(), {
      end(body: string) {
        const { id, method } = JSON.parse(body);
        methods.push(method);
        const response = Object.assign(new PassThrough(), {
          statusCode: 200, rawHeaders: ['Content-Type', 'application/json', 'Mcp-Session-Id', 'foreign-session'],
        });
        reply(response);
        response.end(JSON.stringify({ id, jsonrpc: '2.0', result: {
          protocolVersion: '2025-11-25', serverInfo: { name: 'other', version: '1' }, capabilities: { tools: {} },
        } }));
      },
    }));
  const report = await probeSite(site.url, { allowCrossOrigin: true });
  assert.deepEqual(methods, ['initialize']);
  assert.deepEqual(sessions, []);
  assert.equal(report.checks.find(c => c.id === 'mcp.handshake')?.status, 'fail');
  assert.doesNotMatch(JSON.stringify(report), /foreign-session/);
});
