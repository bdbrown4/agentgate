import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway, type AgentGateway } from '../src/gateway.ts';
import { createFederatedGateway, type FederationEvent } from '../src/federation/index.ts';

const site = { name: 'Store', url: 'https://store.example' };
const origin = 'https://service.example';
const stock = {
  namespace: 'stock', url: origin + '/mcp', protocolVersion: '2026-07-28' as const, tools: { lookup: { public: true } },
};
const planner = { namespace: 'planner', url: origin + '/a2a', skills: ['plan'], public: true };
const answer = { kind: 'message', messageId: 'answer', role: 'agent', parts: [{ kind: 'text', text: 'Ready' }] };
const local = { site, a2a: { public: true, onMessage: () => answer } };

async function call(gateway: AgentGateway, route: 'mcp' | 'a2a', remote = true) {
  const message = {
    kind: 'message', role: 'user', messageId: 'abc', parts: [{ kind: 'text', text: 'Friday' }],
    ...(remote && { metadata: { 'agentgate.skill': 'planner__plan' } }),
  };
  const method = route === 'mcp' ? 'tools/call' : 'message/send';
  const params = route === 'mcp' ? { name: 'stock__lookup', arguments: {} } : { message };
  const res = await gateway.handle(new Request(site.url + '/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  return await res.json() as any;
}

test('origin policy checks the complete configuration before any discovery requests', async () => {
  let attempts = 0;
  const stop = () => { attempts++; throw Error('unexpected transport'); };
  const mcp = { ...stock, headers: stop };
  const a2a = { ...planner, headers: stop };
  const controls = { allowedOrigins: [origin] };
  for (const invalid of [
    { controls: { allowedOrigins: [] }, mcp: [mcp] },
    { controls: { allowedOrigins: [origin + '/mcp'] }, mcp: [mcp] },
    { controls, mcp: [{ ...mcp, url: origin + ':9000/mcp' }] },
    { controls, mcp: [mcp], a2a: [{ ...a2a, url: 'https://planner.service.example/a2a' }] },
    { controls, mcp: [{ ...mcp, fetch: stop }] },
    { controls, a2a: [{ ...a2a, fetch: stop }] },
    { controls, mcp: [{ ...mcp, allowLoopback: true, url: 'http://localhost/mcp' }] },
  ]) {
    await assert.rejects(createFederatedGateway(local, invalid), /Federation/);
  }
  assert.equal(attempts, 0);
  // The exact origin admits discovery. Stop in the header provider before any network I/O.
  await assert.rejects(createFederatedGateway(local, { controls, mcp: [mcp] }), /Federation request failed/);
  assert.equal(attempts, 1);
});

test('an off or unavailable startup switch leaves local handlers live without discovering peers', async () => {
  let calls = 0;
  const fetch = async () => { calls++; throw Error('unexpected transport'); };
  const stalled = () => new Promise<boolean>(() => {});
  for (const enabled of [false, async () => false, async () => { throw Error('offline'); }, () => 'yes' as unknown as boolean, stalled]) {
    const events: FederationEvent[] = [];
    const gateway = await createFederatedGateway(local, {
      controls: { enabled, onEvent: event => { events.push(event); } },
      mcp: [{ ...stock, fetch, timeoutMs: 30 }], a2a: [{ ...planner, fetch }],
    });
    assert.deepEqual(gateway.tools.list(), []);
    assert.equal(gateway.registry.skills.has('planner__plan'), false);
    assert.deepEqual((await call(gateway, 'a2a', false)).result, answer);
    const outcome = enabled === stalled ? 'timeout' : 'blocked';
    assert.deepEqual(events.map(e => [e.protocol, e.operation, e.outcome]).sort(),
      [['a2a', 'startup', outcome], ['mcp', 'startup', outcome]]);
  }
  assert.equal(calls, 0);
});

test('a running gateway checks the switch on both protocols and reports only bounded exchange metadata', async () => {
  const peer = createAgentGateway({
    site: { name: 'Services', url: origin },
    mcp: { tools: [{
      name: 'lookup', public: true, inputSchema: { type: 'object', properties: {} },
      handler: () => ({ content: [{ type: 'text', text: 'Available' }] }),
    }] },
    a2a: { public: true, skills: [{ id: 'plan', name: 'Plan', description: 'Plan pickup' }], onMessage: () => answer },
  });
  let calls = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls++;
    return peer.handle(new Request(String(url), init));
  };
  const events: FederationEvent[] = [];
  let enabled = true;
  const gateway = await createFederatedGateway(local, {
    mcp: [{ ...stock, fetch }], a2a: [{ ...planner, fetch }],
    controls: {
      enabled: async () => enabled,
      onEvent(event) {
        events.push(event);
        if (event.protocol === 'mcp') throw Error('logging offline');
        return Promise.reject(Error('logging offline'));
      },
    },
  });
  assert.deepEqual(events.map(e => e.operation).sort(), ['card', 'server/discover', 'tools/list']);
  enabled = false;
  assert.equal((await call(gateway, 'mcp')).result.isError, true);
  assert.ok((await call(gateway, 'a2a')).error);
  assert.deepEqual((await call(gateway, 'a2a', false)).result, answer);
  assert.equal(calls, 3);
  enabled = true;
  assert.equal((await call(gateway, 'mcp')).result.content[0].text, 'Available');
  assert.deepEqual((await call(gateway, 'a2a')).result, answer);
  assert.equal(calls, 5);
  assert.deepEqual(events.slice(3).map(e => [e.protocol, e.namespace, e.operation, e.outcome]), [
    ['mcp', 'stock', 'tools/call', 'blocked'], ['a2a', 'planner', 'message/send', 'blocked'],
    ['mcp', 'stock', 'tools/call', 'ok'], ['a2a', 'planner', 'message/send', 'ok'],
  ]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['durationMs', 'namespace', 'operation', 'outcome', 'protocol']);
    assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 0);
  }
});

test('the switch can stop dispatch during asynchronous service header preparation', async () => {
  let enabled = true;
  let calls = 0;
  const events: FederationEvent[] = [];
  const gateway = await createFederatedGateway(local, {
    controls: { enabled: () => enabled, onEvent: e => { events.push(e); } },
    a2a: [{
      ...planner,
      async headers() {
        await Promise.resolve();
        if (calls) enabled = false;
        return { 'x-service': 'fixture' };
      },
      async fetch() {
        calls++;
        return Response.json({ skills: [{ id: 'plan', name: 'Plan', description: 'Plan pickup' }] });
      },
    }],
  });
  assert.equal(calls, 1);
  assert.ok((await call(gateway, 'a2a')).error);
  assert.equal(calls, 1);
  assert.deepEqual(events.map(e => [e.operation, e.outcome]), [['card', 'ok'], ['message/send', 'blocked']]);
});

test('MCP tool deadlines count as timeouts', async () => {
  const events: FederationEvent[] = [];
  const gateway = await createFederatedGateway(local, {
    controls: { onEvent: event => { events.push(event); } },
    mcp: [{
      ...stock, timeoutMs: 100,
      async fetch(_url, init) {
        const body = JSON.parse(String(init!.body));
        if (body.method === 'tools/call') return new Promise<Response>(() => {});
        const result = body.method === 'server/discover'
          ? { supportedVersions: [stock.protocolVersion] }
          : { tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] };
        return Response.json({ jsonrpc: '2.0', id: body.id, result });
      },
    }],
  });
  assert.equal((await call(gateway, 'mcp')).result.isError, true);
  assert.deepEqual(events.filter(event => event.operation === 'tools/call').map(event => event.outcome), ['timeout']);
});

test('failed and timed out discovery emit one safe event each, without leaking peer details', async () => {
  const events: FederationEvent[] = [];
  for (const timeout of [false, true]) {
    const fetch = async (): Promise<Response> => {
      if (timeout) return new Promise(() => {});
      throw Error('private service error');
    };
    await assert.rejects(createFederatedGateway(local, {
      controls: { onEvent: event => { events.push(event); } },
      a2a: [{ ...planner, timeoutMs: 30, fetch }],
    }), /Federation request failed for planner/);
  }
  assert.deepEqual(events.map(e => e.outcome), ['failed', 'timeout']);
  assert.doesNotMatch(JSON.stringify(events), /private|service\.example/);
});
