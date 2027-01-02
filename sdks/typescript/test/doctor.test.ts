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

test('a linked HTML guide cannot be replaced by a JSON error with HTTP 200', async () => {
  const { report } = await probe({ onRequest(req, res) {
    if (req.url === '/agents') res.writeHead(200, { 'content-type': 'application/json' }).end('{"error":"trouble"}');
  } });
  assert.equal(check(report, 'fetch.guides.agents').status, 'fail');
  assert.doesNotMatch(JSON.stringify(report), /trouble/);
});

test('a connection card must declare a valid version list for the selected remote', async () => {
  for (const versions of ['2026-07-28', ['2026-07-28', null], ['2026-07-28', ' '], ['2026-07-28']]) {
    const { report } = await probe({ onRequest(req, res) {
      if (req.url !== '/mcp/server-card') return;
      const base = 'http://' + req.headers.host;
      res.writeHead(200, { 'content-type': 'application/mcp-server-card+json' }).end(JSON.stringify({
        remotes: [{ url: base + '/other', supportedProtocolVersions: ['2025-11-25'] },
          { url: base + '/mcp', supportedProtocolVersions: versions }],
      }));
    } });
    assert.equal(check(report, 'mcp.connection-card').status, Array.isArray(versions) && versions.length === 1 ? 'pass' : 'fail');
    assert.equal(report.assessments?.connection.outcome, 'ready');
  }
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

test('a hanging unadvertised probe cannot turn a spent run budget into a pass', async () => {
  const { report, toolCalls } = await probe({
    hangMcp: true,
    onRequest(req, res) {
      if (req.url === '/') res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Bakery</html>');
      else if (req.url !== '/mcp') res.writeHead(404).end();
    },
  }, { timeoutMs: 5_000, maxDurationMs: 400 });
  assert.equal(check(report, 'home.status').status, 'pass');
  assert.equal(report.incomplete, true);
  assert.equal(report.ok, false);
  assert.equal(toolCalls, 0);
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

test('an off-origin advertised remote needs --allow-cross-origin and a public HTTPS target', async () => {
  const options: DoctorSiteOptions = { mcpHomepageLink: false, mcpCard: { layout: 'remotes', remoteUrl: 'http://localhost:{{port}}/mcp' } };
  const refused = await probe(options);
  assert.equal(check(refused.report, 'mcp.handshake').status, 'skip');
  assert.match(check(refused.report, 'mcp.handshake').observed ?? '', /off-origin/);
  const card = check(refused.report, 'mcp.connection-card');
  assert.equal(card.status, 'warn');
  assert.match(card.observed ?? '', /outside/);
  assert.equal(refused.report.ok, true, 'origin refusal is not a failure of the site');

  const blocked = await probe(options, { allowCrossOrigin: true });
  assert.equal(check(blocked.report, 'mcp.handshake').status, 'fail');
  assert.match(check(blocked.report, 'mcp.handshake').observed ?? '', /public HTTPS/);
  assert.equal(check(blocked.report, 'network.origin-bound').status, 'fail');
  assert.equal(blocked.toolCalls, 0);
});

test('redirects off the origin to local services are refused with or without cross-origin discovery', async () => {
  const refused = await probe({ crossOriginRedirect: true });
  assert.equal(check(refused.report, 'fetch.guides.agents-md').status, 'fail');
  assert.match(check(refused.report, 'fetch.guides.agents-md').observed ?? '', /redirect leaves/);
  assert.equal(check(refused.report, 'network.origin-bound').status, 'fail');

  const blocked = await probe({ crossOriginRedirect: true }, { allowCrossOrigin: true });
  assert.equal(check(blocked.report, 'fetch.guides.agents-md').status, 'fail');
  assert.match(check(blocked.report, 'fetch.guides.agents-md').observed ?? '', /public HTTPS/);
  assert.equal(blocked.toolCalls, 0);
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

const reader = 'https://reader.example';

test('front-door checks match HTML, HEAD, Markdown and public documents on a base path with either handshake', async () => {
  for (const legacyHandshakeOnly of [true, false]) {
    const methods: string[] = [];
    const originReads: string[] = [];
    const { report, toolCalls } = await probe({
      basePath: '/demo',
      frontDoor: true,
      legacyHandshakeOnly,
      onRequest(req, res) {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => { body += chunk; });
          req.on('end', () => { methods.push(req.url + ' ' + JSON.parse(body).method); });
        }
        if (req.headers.origin) {
          originReads.push(req.method + ' ' + req.url);
          res.setHeader('Access-Control-Allow-Origin', reader);
        }
      },
    }, { frontDoor: true, origin: reader });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => c.status === 'fail')));
    for (const id of ['front-door.links', 'front-door.markdown', 'front-door.tokens', 'front-door.document.mcp.tool-card',
      'front-door.document.mcp.connection-card', 'origin.llms-txt', 'origin.guides.agents-md', 'origin.ai-catalog',
      'origin.a2a.agent-card', 'origin.mcp.connection-card']) assert.equal(check(report, id).status, 'pass', id);
    assert.equal(originReads.length, 5);
    assert.ok(originReads.every((read) => read.startsWith('GET /demo/') && !read.endsWith('mcp-server-card.json')));
    assert.deepEqual(methods, ['/demo/mcp server/discover',
      ...(legacyHandshakeOnly ? ['/demo/mcp initialize', '/demo/mcp notifications/initialized'] : []), '/demo/mcp tools/list']);
    assert.equal(toolCalls, 0);
  }
});

test('Origin comparison isolates both anonymous reads from supplied headers and reports a 200/403 split', async () => {
  const reads: [string | undefined, string | undefined, string | undefined][] = [];
  const { report, toolCalls } = await probe({
    onRequest(req, res) {
      if (req.url === '/llms.txt') {
        reads.push([req.headers.origin, req.headers.cookie, req.headers.authorization]);
        if (req.headers.origin) {
          res.statusCode = 403;
          res.end('denied by host');
        }
      } else if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', '*');
    },
  }, { headers: { Authorization: 'Bearer fixture-key', Cookie: 'private-cookie' }, origin: reader });
  assert.equal(report.ok, false);
  assert.equal(check(report, 'fetch.llms-txt').status, 'pass');
  const comparison = check(report, 'origin.llms-txt');
  assert.equal(comparison.status, 'fail');
  assert.match(comparison.observed!, /without Origin: HTTP 200.*with Origin: HTTP 403/);
  assert.ok(comparison.expected && comparison.remediation);
  assert.deepEqual(reads.slice(-2), [[undefined, undefined, undefined], [reader, undefined, undefined]]);
  assert.doesNotMatch(JSON.stringify(report), /fixture-key|private-cookie|denied by host/);
  assert.equal(report.checks.some((c) => c.id.startsWith('front-door.')), false);
  assert.equal(toolCalls, 0);
});

test('Origin checks require a readable unchanged document and never allow cross-origin redirects on their own', async () => {
  const { report, toolCalls } = await probe({
    onRequest(req, res) {
      if (!req.headers.origin) return;
      if (req.url === '/llms.txt') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Content-Type', 'text/markdown');
        res.end('# changed');
      } else if (req.url === '/agents.md') {
        res.writeHead(302, { location: 'http://localhost:1/' });
        res.end();
      }
    },
  }, { origin: reader });
  assert.equal(check(report, 'origin.llms-txt').status, 'fail');
  assert.match(check(report, 'origin.llms-txt').observed!, /changed/);
  assert.match(check(report, 'origin.guides.agents-md').observed!, /redirect leaves/);
  assert.match(check(report, 'origin.ai-catalog').observed!, /Access-Control-Allow-Origin/);
  assert.equal(check(report, 'network.origin-bound').status, 'fail');
  assert.equal(toolCalls, 0);
});

test('front-door checks find invalid documents even when the server gives them a 200 status', async () => {
  const invalid: Record<string, [string, string]> = {
    '/agents.md': ['text/markdown', '  '],
    '/llms.txt': ['text/markdown', '<!DOCTYPE html><title>Unavailable</title>'],
    '/.well-known/agent-card.json': ['application/a2a-agent-card+json', 'not JSON'],
    '/.well-known/mcp-server-card.json': ['application/mcp-server-card+json', '{}'],
    '/mcp/server-card': ['application/mcp-server-card+json', '{"name":"missing-remote"}'],
  };
  const { report, toolCalls } = await probe({
    frontDoor: true,
    onRequest(req, res) {
      const override = invalid[req.url!];
      if (override) {
        res.setHeader('Content-Type', override[0]);
        res.end(override[1]);
      }
    },
  }, { frontDoor: true });
  for (const [key, message] of Object.entries({
    'guides.agents-md': /empty body/, 'llms-txt': /HTML page/, 'a2a.agent-card': /malformed JSON/,
    'mcp.tool-card': /missing tools/, 'mcp.connection-card': /missing connection/,
  })) {
    const finding = check(report, 'front-door.document.' + key);
    assert.equal(finding.status, 'fail');
    assert.match(finding.observed!, message);
    assert.ok(finding.expected && finding.remediation);
  }
  assert.equal(toolCalls, 0);
});

test('front-door checks expose missing HEAD links and inconsistent Markdown token estimates', async () => {
  const { report, toolCalls } = await probe({
    frontDoor: true,
    onRequest(req, res) {
      if (req.url !== '/' || req.method !== 'HEAD') return;
      const md = req.headers.accept === 'text/markdown';
      res.setHeader('Content-Type', md ? 'text/markdown' : 'text/html');
      res.setHeader('Vary', 'Accept');
      if (md) res.setHeader('X-Markdown-Tokens', '2.5');
      res.end();
    },
  }, { frontDoor: true });
  assert.equal(check(report, 'front-door.links').status, 'fail');
  assert.match(check(report, 'front-door.links').observed!, /HEAD Link/);
  assert.equal(check(report, 'front-door.markdown').status, 'pass');
  assert.equal(check(report, 'front-door.tokens').status, 'fail');
  assert.equal(toolCalls, 0);
});

test('disabled surfaces stay out of probes even when advertised', async () => {
  const paths = new Set<string>();
  const { report, toolCalls } = await probe({
    frontDoor: true,
    onRequest(req) { paths.add(req.url!); },
  }, { frontDoor: true, origin: reader, disabledSurfaces: ['mcp', 'llmsTxt', 'a2a', 'guides', 'aiCatalog'] });
  assert.deepEqual([...paths], ['/']);
  assert.equal(report.ok, true);
  assert.equal(report.checks.some((c) => c.id.startsWith('origin.')), false);
  assert.equal(toolCalls, 0);
});

test('a custom Markdown guide gets the same document and Origin checks as /agents.md', async () => {
  const { report, toolCalls } = await probe({
    frontDoor: true,
    onRequest(req, res) {
      if (req.url === '/' && req.headers.accept !== 'text/markdown') {
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Vary', 'Accept');
        res.setHeader('Link', '</>; rel=alternate; type="text/markdown", </shop/guide.md>; rel=service-doc; type="text/markdown"');
        res.end('<html><head><link rel="alternate" type="text/markdown" href="/"><link rel="service-doc" type="text/markdown" href="/shop/guide.md"></head><body><a href="/shop/guide.md">Guide</a></body></html>');
      }
      if (req.url === '/shop/guide.md') {
        if (req.headers.origin) res.statusCode = 403;
        res.setHeader('Content-Type', 'text/markdown');
        res.end('# Guide');
      }
    },
  }, { frontDoor: true, origin: reader, disabledSurfaces: ['a2a', 'mcp', 'llmsTxt', 'aiCatalog'] });
  assert.match(check(report, 'fetch.guides.agents-md').observed!, /shop\/guide\.md/);
  assert.equal(check(report, 'front-door.links').status, 'pass');
  assert.equal(check(report, 'origin.guides.agents-md').status, 'fail');
  assert.equal(toolCalls, 0);
});

test('a script cannot stand in for a real initial head, and an HTML body fails Markdown negotiation', async () => {
  const { report, toolCalls } = await probe({
    onRequest(req, res) {
      if (req.url === '/') {
        const markdown = req.headers.accept === 'text/markdown';
        res.setHeader('Content-Type', markdown ? 'text/markdown' : 'text/html');
        res.setHeader('Vary', 'Accept');
        res.setHeader('Link', '</>; rel=alternate; type="text/markdown"');
        res.end('<html><head><script>let tag = \'<link rel="alternate" type="text/markdown" href="/">\';</script></head><body>App</body></html>');
      }
    },
  }, { frontDoor: true, disabledSurfaces: ['mcp', 'llmsTxt', 'a2a', 'guides', 'aiCatalog'] });
  assert.match(check(report, 'front-door.links').observed!, /no Markdown alternate/);
  assert.equal(check(report, 'front-door.markdown').status, 'fail');
  assert.match(check(report, 'front-door.markdown').observed!, /HTML page/);
  assert.equal(toolCalls, 0);
});

test('an unterminated inert block cannot expose links from its contents', async () => {
  for (const opening of ['<!--', '<script>', '<style>', '<template>']) {
    const { report, toolCalls } = await probe({
      onRequest(req, res) {
        if (req.url !== '/') return;
        res.setHeader('Content-Type', 'text/html');
        res.end('<head></head><body><a href="/agents">Guide</a>' + opening +
          'Example snippet <script><a href="/agents.md">Markdown</a>');
      },
    }, { maxDurationMs: 5000 });
    assert.equal(check(report, 'discovery.guides.agents').discoverySource, 'body-link');
    assert.notEqual(check(report, 'discovery.guides.agents-md').discoverySource, 'body-link');
    assert.equal(toolCalls, 0);
  }
});

test('Origin must be an HTTP(S) origin with no path, credentials, query or fragment', async () => {
  for (const origin of ['', 'null', 'https://user:pass@reader.test', 'ftp://reader.test', 'https://reader.test/?q=1',
    'https://reader.test/path', 'https://reader.test/#fragment']) {
    await assert.rejects(probeSite('http://127.0.0.1:1', { origin }), DoctorUsageError);
  }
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
