import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { probeSite } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const run = promisify(execFile);
const client = new URL('./fixtures/url-only-client.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

async function scenario(options: { basePath?: string } = {}) {
  const site = await startDoctorSite(options);
  try {
    // Doctor first: it must leave the business tools untouched.
    const report = await probeSite(site.url, { timeoutMs: 5000 });
    assert.equal(site.toolCalls, 0, 'Doctor made zero tools/call requests');

    // Then an independent client, given only the homepage URL.
    const { stdout } = await run(process.execPath, ['--experimental-strip-types', client, site.url]);
    assert.match(stdout, /discovered MCP endpoint:/);
    assert.match(stdout, /anonymous tools: list_orders$/m);
    assert.match(stdout, /list_orders result: order-1: kettle; order-2: pan/);
    assert.match(stdout, /url-only client: OK/);
    assert.equal(site.toolCalls, 1, 'exactly the client\'s one read-only call ran');
    return report;
  } finally {
    await site.close();
  }
}

test('a URL-only client discovers, lists and calls one tool (root)', async () => {
  const report = await scenario();
  assert.equal(report.ok, true);
});

test('a URL-only client works the same under a changed base path', async () => {
  const report = await scenario({ basePath: '/agent-gateway' });
  assert.equal(report.ok, true);
  assert.match(report.url, /\/agent-gateway/);
});
