import test from 'node:test';
import assert from 'node:assert/strict';
import { formatDoctorReport, probeSite, type DoctorOptions } from '../src/index.ts';
import { startDoctorSite, type DoctorSiteOptions } from './fixtures/doctor-site.ts';

async function probe(siteOptions: DoctorSiteOptions, options: DoctorOptions = {}) {
  const site = await startDoctorSite(siteOptions);
  try {
    const report = await probeSite(site.url, options);
    assert.equal(site.toolCalls, 0);
    assert.equal(report.toolCalls, 0);
    return report;
  } finally {
    await site.close();
  }
}

test('typed paths and an accessible server do not imply a visible URL, or alter CI results', async () => {
  const requests: string[] = [];
  const report = await probe({
    homepageMode: 'helpers', frontDoor: true,
    onRequest(req) { requests.push(req.method + ' ' + req.url); },
  });
  const { assessments, ...legacy } = report;
  assert.equal(assessments.machineReadable.status, 'pass');
  assert.deepEqual(assessments.machineReadable.signals, ['head-metadata', 'http-header', 'ai-catalog']);
  assert.equal(assessments.textOnly.status, 'warn');
  assert.equal(assessments.textOnly.html, 'none');
  assert.equal(assessments.textOnly.markdown, 'skip');
  assert.equal(assessments.connection.outcome, 'ready');
  assert.equal(report.ok, true);
  assert.equal(requests.filter(req => req === 'GET /').length, 1);
  assert.deepEqual(requests.filter(req => !req.startsWith('GET ')), ['POST /mcp', 'POST /mcp']);
  assert.doesNotMatch(formatDoctorReport(legacy), /MCP assessments/);
  assert.equal(Object.values(report.summary).reduce((a, b) => a + b), report.checks.length);
});

test('a visible endpoint on the negotiated homepage survives a missing HEAD response', async () => {
  let reads = 0;
  const report = await probe({
    frontDoor: true, basePath: '/shop',
    onRequest(req, res) {
      if (req.url !== '/shop' || req.headers.accept !== 'text/markdown') return;
      if (req.method === 'HEAD') { res.writeHead(405).end(); return; }
      reads++;
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end('# Shop\nUse http://' + req.headers.host + '/shop/mcp to connect.\nInternal label: omitted-from-report');
    },
  }, { frontDoor: true });
  assert.equal(reads, 1);
  assert.equal(report.checks.find(c => c.id === 'front-door.markdown')?.status, 'fail');
  assert.equal(report.assessments.textOnly.status, 'pass');
  assert.equal(report.assessments.textOnly.html, 'link');
  assert.equal(report.assessments.textOnly.markdown, 'url');
  assert.doesNotMatch(JSON.stringify(report.assessments), /omitted-from-report|127\.0\.0\.1/);
});

test('an unlinked conventional catalog and llms.txt do not imply a homepage advertisement', async () => {
  const { assessments } = await probe({
    homepageMode: 'off',
    onRequest(req, res) {
      if (req.url === '/llms.txt') res.writeHead(200, { 'content-type': 'text/plain' }).end('Connect at http://' + req.headers.host + '/mcp');
    },
  });
  assert.equal(assessments.machineReadable.status, 'warn');
  assert.deepEqual(assessments.machineReadable.signals, []);
  assert.equal(assessments.textOnly.status, 'warn');
  assert.equal(assessments.textOnly.llmsTxt, 'url');
  assert.equal(assessments.connection.status, 'pass');
});

test('a custom route can be advertised only through the HTTP Link header', async () => {
  const { assessments } = await probe({
    mcpAltPath: '/connect', mcpPostOnlyAtAlt: true,
    onRequest(req, res) {
      if (req.url === '/.well-known/mcp-server-card.json') res.writeHead(404).end();
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html', link: '</connect>; rel="alternate mcp"' });
        res.end('<main>Connect at http://' + req.headers.host + '/connect.</main>');
      }
    },
  }, { disabledSurfaces: ['aiCatalog', 'llmsTxt'] });
  assert.deepEqual(assessments.machineReadable.signals, ['http-header']);
  assert.equal(assessments.textOnly.html, 'url');
  assert.equal(assessments.textOnly.llmsTxt, 'skip');
  assert.equal(assessments.connection.status, 'pass');
});

test('visibility is matched against the selected remote when the homepage points elsewhere', async () => {
  const { assessments, handshake } = await probe({
    mcpCard: { remoteUrl: '/custom' }, mcpAltPath: '/custom',
    onRequest(req, res) {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<head><link rel="mcp" href="/mcp"></head><body><a href="/.well-known/ai-catalog.json">Catalog</a> http://' + req.headers.host + '/mcp</body>');
      }
    },
  });
  assert.deepEqual(assessments.machineReadable.signals, ['ai-catalog']);
  assert.equal(assessments.textOnly.html, 'none');
  assert.equal(assessments.connection.outcome, 'ready');
  assert.equal(handshake?.method, 'server/discover');
});

test('a successful legacy handshake supersedes a denied modern attempt', async () => {
  const { assessments, handshake } = await probe({
    onRequest(req, res) {
      if (req.headers['mcp-method'] === 'server/discover') res.writeHead(401).end();
    },
  });
  assert.equal(handshake?.method, 'initialize');
  assert.equal(assessments.connection.outcome, 'ready');
});

test('access denial, a bad handshake and an off-origin skip are distinct', async () => {
  const denied = await probe({ requireMcpAuth: true });
  assert.equal(denied.assessments.connection.outcome, 'unauthorized');
  assert.equal(denied.assessments.connection.status, 'fail');
  const broken = await probe({ mcpPostOnlyAtAlt: true });
  assert.equal(broken.assessments.connection.outcome, 'handshake-failed');
  const blocked = await probe({ mcpCard: { remoteUrl: 'https://other.example/mcp' } });
  assert.equal(blocked.assessments.connection.outcome, 'off-origin');
  assert.equal(blocked.assessments.connection.status, 'skip');
  assert.equal(blocked.assessments.machineReadable.status, 'pass');
  assert.equal(blocked.assessments.textOnly.html, 'none');
});

test('resources-only servers skip listing and fail unmet expectations without invoking a tool', async () => {
  for (const expectTools of [false, true]) {
    const methods: string[] = [];
    const report = await probe({
      onRequest(req, res) {
        if (req.method !== 'POST') return;
        methods.push(String(req.headers['mcp-method']));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
          supportedVersions: ['2026-07-28'], capabilities: { resources: {} },
        } }));
      },
    }, expectTools ? { expectedTools: ['list_orders'] } : {});
    const connection = report.assessments.connection;
    assert.equal(connection.outcome, 'no-tools');
    assert.equal(connection.status, expectTools ? 'fail' : 'skip');
    assert.equal(report.ok, !expectTools);
    assert.deepEqual(methods, ['server/discover']);
    assert.equal(report.checks.find(c => c.id === 'mcp.tools-list')?.status, 'skip');
    assert.equal(report.checks.find(c => c.id === 'mcp.expected-tools')?.status, expectTools ? 'fail' : undefined);
  }
});

test('listing failure differs from a successful empty list', async () => {
  for (const [status, outcome] of [[200, 'ready'], [403, 'forbidden'], [503, 'listing-failed']] as const) {
    const { assessments, tools } = await probe({
      onRequest(req, res) {
        if (req.headers['mcp-method'] !== 'tools/list') return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools: [], cacheScope: 'private', ttlMs: 0 } }));
      },
    });
    assert.equal(tools.count, 0);
    assert.equal(assessments.connection.outcome, outcome);
    assert.equal(assessments.connection.status, status === 200 ? 'pass' : 'fail');
  }
});

test('disabled MCP, no endpoint and incomplete probes cannot claim a connection', async () => {
  const disabled = (await probe({}, { disabledSurfaces: ['mcp'] })).assessments;
  assert.equal(disabled.connection.outcome, 'disabled');
  assert.equal(disabled.machineReadable.status, 'skip');
  assert.equal(disabled.textOnly.status, 'skip');
  const absent = (await probe({ surfaces: { mcp: false } })).assessments;
  assert.equal(absent.machineReadable.status, 'warn');
  assert.equal(absent.connection.outcome, 'no-endpoint');
  const incomplete = (await probeSite('http://127.0.0.1:1')).assessments;
  assert.equal(incomplete.connection.outcome, 'incomplete');
  assert.equal(incomplete.connection.status, 'skip');
  assert.equal(incomplete.textOnly.status, 'skip');
});
