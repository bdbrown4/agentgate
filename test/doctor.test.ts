import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { probeSite, formatDoctorReport, DoctorUsageError } from '../src/doctor.ts';
import type { DoctorOptions, DoctorReport } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';
import type { DoctorSiteOptions } from './fixtures/doctor-site.ts';

// Doctor runs against a real gateway over real HTTP: no mocks.

async function probe(options: DoctorSiteOptions = {}, doctor: DoctorOptions = {}): Promise<{ report: DoctorReport; toolCalls: number; url: string }> {
  const site = await startDoctorSite(options);
  try {
    const report = await probeSite(site.url, { timeoutMs: 5000, ...doctor });
    return { report, toolCalls: site.toolCalls, url: site.url };
  } finally {
    await site.close();
  }
}

const check = (report: DoctorReport, id: string) => {
  const found = report.checks.find((candidate) => candidate.id === id);
  assert.ok(found, `check ${id} is in the report (have: ${report.checks.map((c) => c.id).join(', ')})`);
  return found;
};

test('a healthy site passes every check and Doctor never calls a tool', async () => {
  const { report, toolCalls } = await probe();
  assert.equal(report.ok, true);
  assert.equal(report.incomplete, false);
  assert.deepEqual({ pass: report.summary.pass, warn: report.summary.warn, fail: report.summary.fail, skip: report.summary.skip }, { pass: report.checks.length, warn: 0, fail: 0, skip: 0 });
  assert.equal(check(report, 'discovery.guides.agents').discoverySource, 'body-link');
  assert.equal(check(report, 'discovery.mcp.endpoint').discoverySource, 'body-link');
  assert.equal(report.handshake?.method, 'server/discover');
  assert.deepEqual(report.tools, { listed: ['list_orders'], count: 1 });
  assert.equal(report.toolCalls, 0);
  assert.equal(toolCalls, 0, 'no business tool handler ran');
});

test('metadata-only discovery is a warning, never a passing body-link check', async () => {
  const { report } = await probe({ metadataOnly: true });
  assert.equal(report.ok, true, 'warnings do not fail a run');
  for (const id of ['discovery.guides.agents', 'discovery.llms-txt', 'discovery.ai-catalog', 'discovery.mcp.endpoint']) {
    const found = check(report, id);
    assert.equal(found.status, 'warn', id);
    assert.equal(found.discoverySource, 'head-metadata', id);
    assert.match(found.remediation ?? '', /body-link|plain <a href>/);
  }
  assert.equal(report.summary.fail, 0);
});

test('a broken advertised link fails its fetch check', async () => {
  const { report } = await probe({ brokenGuide: true });
  assert.equal(report.ok, false);
  assert.equal(check(report, 'discovery.guides.agents-md').status, 'pass', 'it is advertised...');
  assert.equal(check(report, 'fetch.guides.agents-md').status, 'fail', '...but it does not answer');
  assert.match(check(report, 'fetch.guides.agents-md').observed ?? '', /HTTP 404/);
});

test('a guide that lists a tool tools/list does not have fails', async () => {
  const { report } = await probe({ staleGuideMarkdown: '# Fixture\n\n## Tools\n- ghost_tool: stale\n' });
  assert.equal(report.ok, false);
  assert.equal(check(report, 'guide.tools-match').status, 'fail');
  assert.match(check(report, 'guide.tools-match').observed ?? '', /ghost_tool/);
});

test('an authenticated site needs the key: without it the handshake fails, with it everything passes', async () => {
  const site = await startDoctorSite({ requireMcpAuth: true });
  try {
    const without = await probeSite(site.url, { timeoutMs: 5000 });
    assert.equal(check(without, 'mcp.handshake').status, 'fail');
    assert.equal(without.ok, false);

    const withKey = await probeSite(site.url, { timeoutMs: 5000, headers: { authorization: 'Bearer ' + site.key } });
    assert.equal(withKey.ok, true);
    assert.equal(check(withKey, 'mcp.handshake').status, 'pass');
    assert.deepEqual(withKey.tools.listed.sort(), ['admin_orders', 'list_orders'], 'the key sees its scoped tool');
    assert.equal(site.toolCalls, 0, 'Doctor listed tools but never called one');
  } finally {
    await site.close();
  }
});

test('a disabled surface is skipped, not failed', async () => {
  const { report } = await probe({ surfaces: { mcp: false } }, { disabledSurfaces: ['mcp'] });
  assert.equal(report.ok, true);
  for (const id of ['discovery.mcp.endpoint', 'discovery.mcp.tool-card', 'mcp.handshake']) {
    assert.equal(check(report, id).status, 'skip', id);
  }
  assert.equal(report.checks.some((c) => c.status === 'fail'), false);
});

test('a hanging endpoint times out inside the bound and does not hang the run', async () => {
  const started = Date.now();
  const { report } = await probe({ hangMcp: true }, { timeoutMs: 250 });
  assert.equal(check(report, 'mcp.handshake').status, 'fail');
  assert.match(check(report, 'mcp.handshake').observed ?? '', /timed out/);
  assert.equal(report.incomplete, false);
  assert.ok(Date.now() - started < 10_000, 'the bounds ended the run');
});

test('the total time budget bounds the whole run, not just one request', async () => {
  const started = Date.now();
  const { report } = await probe({ hangMcp: true }, { timeoutMs: 5000, maxDurationMs: 300 });
  assert.ok(report.durationMs < 5000, 'the run stopped at its budget, not the per-request timeout');
  assert.ok(Date.now() - started < 5000);
  assert.equal(check(report, 'mcp.handshake').status, 'fail');
});

test('legacy servers: falls back to initialize when server/discover is refused', async () => {
  const { report } = await probe({ legacyHandshakeOnly: true });
  assert.equal(check(report, 'mcp.handshake').status, 'pass');
  assert.equal(report.handshake?.method, 'initialize');
  assert.deepEqual(report.tools, { listed: ['list_orders'], count: 1 });
});

test('a site under a base path is probed from its homepage URL alone', async () => {
  const { report } = await probe({ basePath: '/gateway' });
  assert.equal(report.ok, true);
  assert.match(report.url, /\/gateway/);
  assert.equal(check(report, 'discovery.mcp.endpoint').discoverySource, 'body-link');
  assert.equal(check(report, 'fetch.mcp.endpoint').status, 'pass');
  assert.equal(report.handshake?.method, 'server/discover');
});

// SEP-2127 discovery: catalog -> server card -> remote. The homepage link is
// a usability nicety, not the only way to find a server.

test('a remotes[] card is followed without a homepage MCP link', async () => {
  const { report, toolCalls } = await probe({ mcpHomepageLink: false, mcpCard: { layout: 'remotes' } });
  assert.equal(report.ok, true);
  const discovery = check(report, 'discovery.mcp.endpoint');
  assert.equal(discovery.status, 'warn', 'a missing homepage link is a usability finding, not a skip');
  assert.equal(discovery.discoverySource, 'ai-catalog');
  assert.equal(check(report, 'fetch.mcp.endpoint').status, 'pass', 'the card-backed endpoint is probed');
  assert.equal(check(report, 'mcp.handshake').status, 'pass');
  assert.equal(check(report, 'mcp.connection-card').status, 'pass');
  assert.deepEqual(report.tools, { listed: ['list_orders'], count: 1 });
  assert.equal(report.toolCalls, 0);
  assert.equal(toolCalls, 0, 'no business tool handler ran');
});

test('a default transport.url card is followed without a homepage MCP link', async () => {
  const { report } = await probe({ mcpHomepageLink: false });
  assert.equal(report.ok, true);
  assert.equal(check(report, 'mcp.handshake').status, 'pass');
  assert.equal(check(report, 'mcp.connection-card').status, 'pass');
});

test('a remotes[] card validates against the negotiated protocol', async () => {
  const { report, toolCalls } = await probe({ mcpCard: { layout: 'remotes' } });
  assert.equal(report.ok, true);
  assert.equal(check(report, 'mcp.connection-card').status, 'pass');
  assert.equal(check(report, 'mcp.handshake').status, 'pass');
  assert.equal(toolCalls, 0);
});

test('the advertised remote is used even when the default endpoint refuses POSTs', async () => {
  const { report, toolCalls } = await probe({
    mcpHomepageLink: false,
    mcpAltPath: '/alt/mcp',
    mcpPostOnlyAtAlt: true,
    mcpCard: { layout: 'remotes', remoteUrl: '/alt/mcp' },
  });
  assert.equal(check(report, 'mcp.handshake').status, 'pass');
  assert.match(check(report, 'mcp.handshake').observed ?? '', /\/alt\/mcp/);
  assert.equal(check(report, 'mcp.connection-card').status, 'pass');
  assert.equal(toolCalls, 0);
});

test('a card whose supported versions exclude the negotiated protocol fails', async () => {
  const { report } = await probe({ mcpCard: { layout: 'remotes', supportedProtocolVersions: ['1999-01-01'] } });
  assert.equal(report.ok, false);
  const card = check(report, 'mcp.connection-card');
  assert.equal(card.status, 'fail');
  assert.match(card.observed ?? '', /1999-01-01/);
});

test('an advertised remote that does not answer fails explicitly', async () => {
  const { report } = await probe({ mcpCard: { layout: 'remotes', remoteUrl: '/missing/mcp' } });
  assert.equal(report.ok, false);
  const handshake = check(report, 'mcp.handshake');
  assert.equal(handshake.status, 'fail');
  assert.match(handshake.observed ?? '', /advertised MCP server .* is unreachable/);
});

test('an off-origin advertised remote is not probed without --allow-cross-origin', async () => {
  const options: DoctorSiteOptions = { mcpHomepageLink: false, mcpCard: { layout: 'remotes', remoteUrl: 'http://localhost:{{port}}/mcp' } };
  const refused = await probe(options);
  assert.equal(check(refused.report, 'mcp.handshake').status, 'skip');
  assert.match(check(refused.report, 'mcp.handshake').observed ?? '', /off-origin/);
  const card = check(refused.report, 'mcp.connection-card');
  assert.equal(card.status, 'warn');
  assert.match(card.observed ?? '', /outside/);
  assert.equal(refused.report.ok, true, 'origin refusal is not a failure of the site');

  const allowed = await probe(options, { allowCrossOrigin: true });
  assert.equal(check(allowed.report, 'mcp.handshake').status, 'pass');
  assert.equal(check(allowed.report, 'mcp.connection-card').status, 'pass');
});

test('redirects off the origin are refused unless explicitly allowed', async () => {
  const refused = await probe({ crossOriginRedirect: true });
  assert.equal(check(refused.report, 'fetch.guides.agents-md').status, 'fail');
  assert.match(check(refused.report, 'fetch.guides.agents-md').observed ?? '', /redirect leaves/);
  assert.equal(check(refused.report, 'network.origin-bound').status, 'fail');

  const allowed = await probe({ crossOriginRedirect: true }, { allowCrossOrigin: true });
  assert.equal(check(allowed.report, 'fetch.guides.agents-md').status, 'pass');
});

test('an unreachable site is an incomplete run, not a crash', async () => {
  const report = await probeSite('http://127.0.0.1:1/', { timeoutMs: 1000 });
  assert.equal(report.incomplete, true);
  assert.equal(report.ok, false);
  assert.equal(check(report, 'home.reachable').status, 'fail');
});

test('an invalid URL is a usage error', async () => {
  await assert.rejects(probeSite('not a url'), DoctorUsageError);
  await assert.rejects(probeSite('ftp://example.com'), DoctorUsageError);
});

test('the human report names failures and their fixes', async () => {
  const { report } = await probe({ brokenGuide: true });
  const text = formatDoctorReport(report);
  assert.match(text, /FAIL fetch\.guides\.agents-md/);
  assert.match(text, /fix:/);
  assert.match(text, /FAILED/);
});

// The saved baseline: the healthy fixture's report, with everything
// environment-specific (URL, port, timing, version) stripped. A regression in
// check ids, statuses or discovery sources shows up as a baseline diff.
const normalize = (report: DoctorReport) => ({
  checks: report.checks.map(({ id, title, status, discoverySource }) => ({ id, title, status, ...(discoverySource ? { discoverySource } : {}) })),
  summary: report.summary,
  tools: report.tools,
  handshake: report.handshake ? { method: report.handshake.method, protocolVersion: report.handshake.protocolVersion, session: report.handshake.session } : undefined,
  incomplete: report.incomplete,
  ok: report.ok,
});

test('the healthy fixture matches the saved baseline report', async () => {
  const { report } = await probe();
  const baseline = JSON.parse(await readFile(new URL('./fixtures/doctor-baseline.json', import.meta.url), 'utf8'));
  assert.deepEqual(normalize(report), baseline);
});
