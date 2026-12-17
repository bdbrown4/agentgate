import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { FederationDestinationError, publicFederationRequest } from '../src/federation/https.ts';
import { publicLookup } from '../src/public-https.ts';
import { createFederatedGateway, type FederationEvent } from '../src/federation/index.ts';

const target = new URL('https://stock.example:8443/v1/mcp?q=one%20two');
const init = () => ({ headers: new Headers(), signal: new AbortController().signal });

// Only the socket boundary is simulated. Exercise the real response adapter
// without making a DNS request or contacting an external service.
function fixture(t: TestContext, statusCode = 200, type = 'application/json') {
  const sent: { options: https.RequestOptions; body?: string; response: PassThrough }[] = [];
  t.mock.method(https, 'request', (options: https.RequestOptions, reply: (stream: PassThrough) => void) => {
    const response = Object.assign(new PassThrough(), {
      statusCode, rawHeaders: ['Content-Type', type, 'Mcp-Session-Id', 'test'],
    });
    return Object.assign(new EventEmitter(), {
      end(body?: string) {
        sent.push({ options, body, response });
        reply(response);
      },
    });
  });
  return sent;
}

test('origin policy routes MCP discovery and A2A cards through the checked socket transport', async t => {
  const sent = fixture(t);
  const events: FederationEvent[] = [];
  const gateway = createFederatedGateway({ site: { name: 'Shop', url: 'https://shop.example' } }, {
    controls: { allowedOrigins: [target.origin], onEvent: e => { events.push(e); } },
    mcp: [{ namespace: 'stock', url: target.origin + '/mcp', protocolVersion: '2026-07-28',
      tools: { lookup: { public: true } } }],
    a2a: [{ namespace: 'pickup', url: target.origin + '/a2a', skills: ['plan'], public: true }],
  });
  // Satisfy both protocols at the HTTPS boundary without any network traffic.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2);
  const card = sent.find(s => s.options.method === 'GET')!;
  assert.equal(card.options.path, '/.well-known/agent-card.json');
  card.response.end(JSON.stringify({ skills: [{ id: 'plan', name: 'Plan', description: 'Pickup planning' }] }));
  const discovery = sent.find(s => s.options.method === 'POST')!;
  const reply = (exchange: typeof discovery, result: unknown) =>
    exchange.response.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(exchange.body!).id, result }));
  reply(discovery, { supportedVersions: ['2026-07-28'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 3);
  reply(sent[2], { tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] });
  const ready = await gateway;
  assert.equal(ready.registry.skills.has('pickup__plan'), true);
  assert.equal(ready.tools.list()[0].name, 'stock__lookup');
  for (const { options } of sent) {
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.hostname, target.hostname);
    assert.equal(options.port, '8443');
  }
  assert.deepEqual(events.map(e => e.operation).sort(), ['card', 'server/discover', 'tools/list']);
  assert.ok(events.every(e => e.outcome === 'ok'));
});

test('HTTPS federation delegates resolution to each isolated TLS connection', async t => {
  const sent = fixture(t);
  const body = JSON.stringify({ text: 'café' });
  const headers = new Headers({ host: 'ignored.example', 'content-length': '0', 'mcp-method': 'tools/call' });
  const response = await publicFederationRequest(target, { ...init(), method: 'POST', headers, body });
  const { options } = sent[0];
  assert.equal(options.hostname, 'stock.example');
  assert.equal(options.port, '8443');
  assert.equal(options.path, '/v1/mcp?q=one%20two');
  assert.equal(options.method, 'POST');
  assert.equal(options.lookup, publicLookup);
  assert.equal(options.rejectUnauthorized, true);
  assert.ok(options.agent instanceof https.Agent);
  assert.notEqual(options.agent, https.globalAgent);
  assert.deepEqual(options.headers, {
    'accept-encoding': 'identity', 'content-length': String(Buffer.byteLength(body)), 'mcp-method': 'tools/call',
  });
  assert.equal(sent[0].body, body);
  assert.equal(response.headers.get('mcp-session-id'), 'test');
  sent[0].response.end(body);
  assert.deepEqual(await response.json(), { text: 'café' });
  const second = await publicFederationRequest(target, { ...init(), method: 'DELETE' });
  assert.notEqual(sent[1].options.agent, options.agent);
  await second.body!.cancel();
});

test('HTTPS federation refuses non-public literals or cancelled requests before dispatch', async t => {
  const sent = fixture(t);
  for (const url of ['http://stock.example', 'https://127.0.0.1', 'https://[::1]']) {
    await assert.rejects(publicFederationRequest(new URL(url), init()), FederationDestinationError);
  }
  await assert.rejects(publicFederationRequest(target, { ...init(), signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(sent.length, 0);
});

test('HTTPS federation closes redirect responses without following them', async t => {
  const sent = fixture(t, 307);
  await assert.rejects(publicFederationRequest(target, init()), FederationDestinationError);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].response.destroyed);
});

test('HTTPS federation keeps connection failures distinct from destination refusals', async t => {
  const failure = new Error('Connection failed');
  t.mock.method(https, 'request', () => {
    const socket = new EventEmitter();
    return Object.assign(socket, { end: () => socket.emit('error', failure) });
  });
  await assert.rejects(publicFederationRequest(target, init()), error => error === failure);
});

for (const status of [202, 204, 205]) {
  test('HTTPS federation handles status ' + status + ' without requiring a JSON response', async t => {
    const sent = fixture(t, status);
    const response = await publicFederationRequest(target, init());
    assert.equal(response.status, status);
    if (status === 202) {
      await response.body!.cancel();
    } else {
      assert.equal(response.body, null);
    }
    assert.ok(sent[0].response.destroyed);
  });
}

test('HTTPS federation streams SSE with backpressure and stops on reader cancellation', async t => {
  const sent = fixture(t, 200, 'text/event-stream');
  const response = await publicFederationRequest(target, init());
  const stream = sent[0].response;
  const frame = 'data: {}\n\n';
  stream.write(frame);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stream.readableLength, Buffer.byteLength(frame));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), frame);
  const pending = reader.read();
  stream.write(frame);
  await reader.cancel();
  assert.equal((await pending).done, true);
  assert.ok(stream.destroyed);
});

test('HTTPS federation aborts a pending body read after receiving headers', async t => {
  const sent = fixture(t);
  const controller = new AbortController();
  const response = await publicFederationRequest(target, { ...init(), signal: controller.signal });
  assert.equal(sent[0].options.signal, controller.signal);
  const pending = response.body!.getReader().read();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok(sent[0].response.destroyed);
});

test('HTTPS federation releases a response aborted before its first read', async t => {
  const sent = fixture(t);
  const controller = new AbortController();
  const response = await publicFederationRequest(target, { ...init(), signal: controller.signal });
  controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sent[0].response.destroyed);
  await assert.rejects(response.text(), { name: 'AbortError' });
});
