import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, createMcpAnalytics, type McpCount } from '../src/index.ts';
import { createMcpAnalytics as fromTraffic } from '../src/traffic.ts';

const site = { name: 'Local test', url: 'https://shop.example' };
const HOUR = 3_600_000;
function call(id: unknown, method = 'tools/list', headers: Record<string, string> = {}) {
  return new Request(site.url + '/mcp?secret=private', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', method, id, params: {} }),
  });
}

test('opt-in counter retention uses UTC buckets, drops future rows and copies snapshots', async t => {
  assert.equal(createMcpAnalytics, fromTraffic);
  for (const hours of [0, -1, 25, 1.1, Infinity]) assert.throws(() => fromTraffic({ hours }), RangeError);
  const start = 500_000 * HOUR;
  t.mock.timers.enable({ apis: ['Date'], now: start + HOUR - 1 });
  const totals = createMcpAnalytics({ hours: 2 });
  const g = createAgentGateway({ site, mcpAnalytics: totals });
  await g.handle(call('sensitive-id'));
  const rows = totals.snapshot();
  assert.deepEqual(rows, [{ hour: start, method: 'tools/list', protocol: 'legacy',
    outcome: 'success', source: 'unattributed', count: 1 }]);
  rows[0].count = 123;
  t.mock.timers.tick(1);
  await g.handle(call(0));
  assert.deepEqual(totals.snapshot().map(row => row.count), [1, 1]);
  t.mock.timers.tick(HOUR);
  assert.deepEqual(totals.snapshot().map(row => row.hour), [start + HOUR]);
  t.mock.timers.setTime(start);
  assert.deepEqual(totals.snapshot(), []);
});

test('a failing sink, unrecognized hints and reused ids never change a response', async () => {
  const events: Readonly<McpCount>[] = [];
  const metrics = createMcpAnalytics({
    classify(req) { return req.headers.get('x-hint') as McpCount['source']; },
    async onCount(event) {
      events.push(event);
      throw Error('offline');
    },
  });
  const g = createAgentGateway({ site, mcpAnalytics: metrics, rateLimit: false });
  const replies = await Promise.all(Array.from({length: 80}, (_, i) =>
    g.handle(call('private', 'tools/list', { 'x-hint': i % 2 ? 'referral' : 'private-' + i }))));
  for (const reply of replies) {
    assert.equal(reply.status, 200);
    assert.deepEqual((await reply.json()).result.tools, []);
  }
  assert.equal(events.length, 80);
  assert.ok(events.every(row => Object.isFrozen(row) && row.count === 1));
  assert.deepEqual([...new Set(events.map(e => e.source))].sort(), ['referral', 'unattributed']);
  assert.equal(JSON.stringify(events).includes('private'), false);
  for (const source of ['referral', 'unattributed']) {
    assert.equal(metrics.snapshot().filter(row => row.source === source).reduce((n, row) => n + row.count, 0), 40);
  }
});

test('invalid ids, unknown methods, notifications and pre-dispatch rejections are excluded', async () => {
  const metrics = createMcpAnalytics();
  const g = createAgentGateway({ site, mcpAnalytics: metrics });
  for (const id of [undefined, null, false, 1.2, Number.MAX_SAFE_INTEGER + 1]) await g.handle(call(id));
  await g.handle(call(1, 'private/method'));
  await g.handle(call(1, 'ping'));
  await g.handle(call(1, 'initialize', { 'mcp-protocol-version': 'invalid' }));
  assert.deepEqual(metrics.snapshot(), []);
});

test('enabling analytics leaves HTTP, session and audit behavior intact', async () => {
  const metrics = createMcpAnalytics();
  const plain = createAgentGateway({ site });
  const audited: string[] = [];
  const measured = createAgentGateway({ site, mcpAnalytics: metrics, onEvent: e => { audited.push(e.type); } });
  const baseline = await plain.handle(call(1));
  const observed = await measured.handle(call(1));
  assert.equal(observed.status, baseline.status);
  assert.equal(await observed.text(), await baseline.text());
  assert.equal(audited.length, 1);
  const started = await measured.handle(call(2, 'initialize'));
  const sid = started.headers.get('mcp-session-id');
  assert.ok(sid);
  await measured.handle(call(3, 'tools/list', { 'mcp-session-id': sid }));
  assert.equal(JSON.stringify(metrics.snapshot()).includes(sid), false);
  assert.equal(metrics.snapshot().reduce((n, row) => n + row.count, 0), 3);
});
