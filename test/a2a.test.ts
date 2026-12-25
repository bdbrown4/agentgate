import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

const gatewayWithEcho = () => createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example', description: 'Commercial kitchen supplies.' },
  a2a: {
    skills: [{ id: 'catalog-lookup', name: 'Catalog lookup', description: 'Find a product in the catalog.' }],
    onMessage: (message) => ({
      kind: 'message',
      messageId: 'reply-1',
      role: 'agent',
      parts: [{ kind: 'text', text: `echo: ${message.parts.map((p) => p.text).join(' ')}` }],
    }),
  },
});

test('GET /.well-known/agent-card.json serves a valid Agent Card', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/.well-known/agent-card.json'));
  assert.equal(res.status, 200);
  const card = await res.json();
  assert.equal(card.name, 'Mentor Kitchen Supply');
  assert.equal(card.protocolVersion, '0.3.0');
  assert.equal(card.url, 'https://kitchen.example/a2a');
  assert.equal(card.skills[0].id, 'catalog-lookup');
  assert.deepEqual(card.skills[0].tags, []);
  assert.equal(card.security, undefined);
  assert.equal(card.provider, undefined);
});

const site = { name: 'Bakery', url: 'https://bakery.example' };
const cardPath = '/.well-known/agent-card.json';
const cardType = 'application/a2a-agent-card+json';

test('both A2A card generations emit required tags and preserve supplied examples', async () => {
  const skills = [
    { id: 'pickup', name: 'Pickup', description: 'Find a date.' },
    { id: 'stock', name: 'Stock', description: 'Read stock.', tags: ['catalog'], examples: ['Any bread?'] },
  ];
  const gateway = createAgentGateway({ site, a2a: { skills } });
  for (const [path, modern] of [['/.well-known/agent.json', false], [cardPath, false], [cardPath, true]] as const) {
    const headers = new Headers();
    if (modern) headers.set('A2A-Version', '1.0');
    const response = await gateway.handle(new Request(site.url + path, { headers }));
    const card = await response.json();
    assert.deepEqual(card.skills[0].tags, []);
    assert.deepEqual(card.skills[1].tags, ['catalog']);
    assert.deepEqual(card.skills[1].examples, ['Any bread?']);
  }
  assert.equal('tags' in skills[0], false);
});

test('A2A cards negotiate media type and protocol independently, preserving anonymous metadata', async () => {
  const provider = { organization: site.name, url: site.url };
  const documentationUrl = site.url + '/agents';
  const gateway = createAgentGateway({ site, a2a: { provider, documentationUrl, public: true } });
  for (const [accept, expectedType] of [
    ['*/*', cardType], ['application/*', cardType], ['application/json', 'application/json'],
    ['application/json, text/plain, */*', 'application/json'],
    ['APPLICATION/JSON; q=0.95, ' + cardType + ';q=.8', 'application/json'],
    ['application/json, ' + cardType, cardType],
    ['application/json;q=0, */*', cardType],
    ['application/json;q=.2, ' + cardType + ';q=.9', cardType],
    ['application/other;note="quoted, application/json"', cardType],
  ]) {
    for (const version of ['0.3', '1.0']) {
      const headers = { accept, 'A2A-Version': version };
      const get = await gateway.handle(new Request(site.url + cardPath, { headers }));
      const head = await gateway.handle(new Request(site.url + cardPath, { headers, method: 'HEAD' }));
      assert.equal(get.headers.get('content-type'), expectedType + '; charset=utf-8', accept);
      assert.equal(get.headers.get('vary'), 'Accept, A2A-Version');
      assert.deepEqual([...head.headers], [...get.headers]);
      assert.equal(head.body, null);
      const card = await get.json();
      assert.deepEqual(card.provider, provider);
      assert.equal(card.documentationUrl, documentationUrl);
      assert.deepEqual(card.securitySchemes, {});
      assert.deepEqual(card.security, version === '0.3' ? [] : undefined);
      assert.deepEqual(card.securityRequirements, version === '1.0' ? [] : undefined);
      assert.equal(card.supportedInterfaces?.[0].protocolVersion ?? card.protocolVersion, version === '1.0' ? '1.0' : '0.3.0');
    }
  }
  const alias = await gateway.handle(new Request(site.url + '/.well-known/agent.json', {
    headers: { 'A2A-Version': '1.0', accept: cardType },
  }));
  assert.equal(alias.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal((await alias.json()).protocolVersion, '0.3.0');
});

test('public card metadata cannot override mandatory authentication or message scopes', async () => {
  const keyed = createAgentGateway({
    site, a2a: { public: true }, auth: { required: true, keys: [{ key: 'fixture' }] },
  });
  const scoped = createAgentGateway({ site, a2a: { public: true, scopes: ['invoke'] } });
  const protectedGateway = createAgentGateway({
    site, a2a: { public: true }, auth: { required: true, authenticators: [{ authenticate: () => undefined }] },
  });
  for (const version of ['0.3', '1.0']) {
    const request = new Request(site.url + cardPath, { headers: { 'A2A-Version': version } });
    const card = await (await keyed.handle(request)).json();
    assert.ok(card.securitySchemes.apiKey);
    assert.ok((card.securityRequirements ?? card.security).length);
    for (const gw of [scoped, protectedGateway]) {
      const protectedCard = await (await gw.handle(request)).json();
      assert.equal(protectedCard.securitySchemes, undefined);
      assert.equal(protectedCard.security, undefined);
      assert.equal(protectedCard.securityRequirements, undefined);
    }
  }
  assert.equal((await keyed.handle(new Request(site.url + '/a2a', { method: 'POST' }))).status, 401);
});

test('A2A GET, HEAD and OPTIONS point to the mounted card and advertise only supported methods', async () => {
  const prefix = '/v1';
  const gateway = createAgentGateway({ site, basePath: prefix, a2a: { onMessage: () => assert.fail('unexpected message') } });
  const request = (method: string, path = '/a2a') => gateway.handle(new Request(site.url + prefix + path, { method }));
  const get = await request('GET');
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST, OPTIONS');
  assert.equal(get.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await get.json(), { error: 'method_not_allowed', agentCard: site.url + prefix + cardPath });
  const head = await request('HEAD');
  assert.equal(head.status, 405);
  assert.deepEqual([...head.headers], [...get.headers]);
  assert.equal(head.body, null);
  assert.equal(gateway.isDocument(prefix + '/a2a'), false);
  for (const path of ['/a2a', cardPath, '/.well-known/agent.json']) {
    const options = await request('OPTIONS', path);
    const methods = path === '/a2a' ? 'POST, OPTIONS' : 'GET, HEAD, OPTIONS';
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('allow'), methods);
    assert.equal(options.headers.get('access-control-allow-methods'), methods);
    const accepted = options.headers.get('access-control-allow-headers')?.split(/,\s*/);
    for (const header of ['content-type', 'authorization', 'x-api-key', 'accept']) assert.ok(accepted?.includes(header));
    assert.equal(options.headers.get('access-control-allow-headers')?.includes('a2a-version'), !path.endsWith('/agent.json'));
  }
  const disabled = createAgentGateway({ site, surfaces: { a2a: false } });
  assert.equal((await disabled.handle(new Request(site.url + '/a2a'))).status, 404);
});

test('POST /a2a message/send dispatches to the handler', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'message/send',
      params: { message: { role: 'user', parts: [{ kind: 'text', text: 'hi there' }] } },
    }),
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    jsonrpc: '2.0', id: 7,
    result: { kind: 'message', messageId: 'reply-1', role: 'agent', parts: [{ kind: 'text', text: 'echo: hi there' }] },
  });
});

for (const v1 of [false, true]) {
  const version = v1 ? '1.0' : '0.3';
  const message = v1
    ? { role: 'ROLE_USER', messageId: 'ask', parts: [{ text: 'pickup' }] }
    : { kind: 'message', role: 'user', messageId: 'ask', parts: [{ kind: 'text', text: 'pickup' }] };
  for (const stream of [false, true]) {
    const method = v1 ? (stream ? 'SendStreamingMessage' : 'SendMessage') : (stream ? 'message/stream' : 'message/send');
    const request = (configuration?: unknown) => new Request(site.url + '/a2a', {
      method: 'POST',
      headers: { 'A2A-Version': version, 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 21, method, params: { message, configuration } }),
    });

    test(`${method} passes client output modes to the handler without changing response framing`, async () => {
      const observed: (readonly string[] | undefined)[] = [];
      const gateway = createAgentGateway({ site, a2a: { onMessage: (_message, ctx) => {
        observed.push(ctx.acceptedOutputModes);
        const modes = ctx.acceptedOutputModes;
        return {
          kind: 'message', role: 'agent', messageId: 'answer',
          parts: [
            ...(!modes?.length || modes.includes('text/plain') ? [{ kind: 'text', text: 'Friday' }] : []),
            ...(!modes?.length || modes.includes('application/json') ? [{ kind: 'data', data: { day: 'Friday' } }] : []),
          ],
        };
      } } });
      const text = v1 ? { text: 'Friday' } : { kind: 'text', text: 'Friday' };
      const data = v1 ? { data: { day: 'Friday' } } : { kind: 'data', data: { day: 'Friday' } };
      const cases: [string[] | undefined, unknown[]][] = [
        [['application/json'], [data]], [['text/plain'], [text]],
        [['application/json', 'text/plain'], [text, data]], [[], [text, data]], [undefined, [text, data]],
      ];
      for (const [acceptedOutputModes, parts] of cases) {
        const res = await gateway.handle(request(acceptedOutputModes && { acceptedOutputModes, historyLength: 0 }));
        assert.equal(res.headers.get('content-type')?.split(';')[0], stream ? 'text/event-stream' : 'application/json');
        const response = stream ? JSON.parse((await res.text()).trim().replace(/^data: /, '')) : await res.json();
        assert.equal(response.id, 21);
        assert.deepEqual((v1 ? response.result.message : response.result).parts, parts);
      }
      assert.deepEqual(observed, cases.map(([modes]) => modes));
      if (v1) {
        for (const unset of [null, { acceptedOutputModes: null }]) {
          await (await gateway.handle(request(unset))).text();
        }
        assert.deepEqual(observed.slice(cases.length), [undefined, undefined]);
      }
    });

    test(`${method} rejects malformed output preferences before dispatch`, async () => {
      let calls = 0;
      const gateway = createAgentGateway({ site, a2a: { onMessage: () => { calls++; } } });
      for (const configuration of [
        'text/plain', [], { acceptedOutputModes: 'application/json' }, { acceptedOutputModes: [false] },
        { acceptedOutputModes: ['text/plain', null] }, { acceptedOutputModes: [' '] },
        ...(!v1 ? [null, { acceptedOutputModes: null }] : []),
      ]) {
        const res = await gateway.handle(request(configuration));
        const { id, error } = await res.json();
        assert.equal(id, 21);
        assert.equal(error.code, -32602);
        assert.match(error.message, /configuration/);
      }
      assert.equal(calls, 0);
    });
  }
}

test('POST /a2a with a bad body returns a JSON-RPC error', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', { method: 'POST', body: 'not json' }));
  const body = await res.json();
  assert.equal(body.error.code, -32700);
});

test('POST /a2a with an unknown method returns -32601', async () => {
  const res = await gatewayWithEcho().handle(new Request('http://localhost/a2a', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'nope' }),
  }));
  assert.equal((await res.json()).error.code, -32601);
});
