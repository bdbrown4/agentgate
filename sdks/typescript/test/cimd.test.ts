import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createAgentGateway } from '../src/gateway.ts';

const REDIRECT = 'https://client.example/callback';
const META = 'https://client.example/oauth-client.json';

type FetchCall = { url: string };

const makeGateway = (oauth: Record<string, unknown> = {}, calls: FetchCall[] = []) => {
  const metadata: Record<string, unknown> = {
    client_id: META,
    client_name: 'Example Agent',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push({ url });
    return new Response(JSON.stringify(metadata), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return {
    metadata,
    gateway: createAgentGateway({
      site: { name: 'CIMD Inc', url: 'https://test.example' },
      auth: { keys: [{ key: 'secret-key', name: 'ben', scopes: ['read'] }], oauth: { allowClientMetadataDocuments: true, fetch: fakeFetch, ...oauth } },
      mcp: {
        tools: [{
          name: 'ping',
          inputSchema: { type: 'object' },
          scopes: ['read'],
          handler: () => ({ content: [{ type: 'text', text: 'pong' }] }),
        }],
      },
    }),
  };
};

const authorize = (gateway: ReturnType<typeof makeGateway>['gateway'], clientId: string, redirect = REDIRECT) =>
  gateway.handle(new Request(
    'https://test.example/oauth/authorize?response_type=code&scope=read' +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirect)}` +
      '&code_challenge=abc&code_challenge_method=S256',
    { headers: { authorization: 'Bearer secret-key' } },
  ));

test('registration and metadata documents apply the same redirect rules and response headers', async () => {
  for (const redirectUris of [
    [], ['relative/path'], ['http://client.example/callback'], [REDIRECT + '#fragment'],
    [REDIRECT, 'http://client.example/other'], [REDIRECT + 'x'.repeat(2048)], Array(6).fill(REDIRECT),
  ]) {
    const { gateway, metadata } = makeGateway();
    metadata.redirect_uris = redirectUris;
    const registration = await gateway.handle(new Request('https://test.example/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(metadata),
    }));
    const document = await authorize(gateway, META);
    for (const response of [registration, document]) {
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const error = await registration.json();
    assert.equal(error.error, 'invalid_redirect_uri');
    assert.deepEqual(await document.json(), error);
  }
});

test('a client_id URL is resolved from its metadata document', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({}, calls);
  const res = await authorize(gateway, META);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') ?? '', new RegExp(`^${REDIRECT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\?code=`));
  assert.deepEqual(calls, [{ url: META }]);
});

test('a resolved client is cached: the second authorize does not refetch', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({}, calls);
  await authorize(gateway, META);
  await authorize(gateway, META);
  assert.equal(calls.length, 1);
});

test('metadata that does not name itself is rejected', async () => {
  const calls: FetchCall[] = [];
  const { gateway, metadata } = makeGateway({}, calls);
  metadata.client_id = 'https://evil.example/other.json';
  const res = await authorize(gateway, META);
  assert.equal(res.status, 401);
  assert.match(await res.text(), /client_id/);
});

test('only https client_id URLs are fetched', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({}, calls);
  const res = await authorize(gateway, 'http://client.example/oauth-client.json');
  assert.equal(res.status, 401);
  assert.deepEqual(calls, []);
});

test('redirect_uri must appear in the metadata document', async () => {
  const { gateway } = makeGateway();
  const res = await authorize(gateway, META, 'https://attacker.example/callback');
  assert.equal(res.status, 400);
  assert.match(await res.text(), /redirect_uri/);
});

test('metadata documents can be turned off entirely', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({ allowClientMetadataDocuments: false }, calls);
  const res = await authorize(gateway, META);
  assert.equal(res.status, 401);
  assert.deepEqual(calls, []);
});

test('client metadata loading is off unless the host opts in', async () => {
  const calls: FetchCall[] = [];
  // undefined is the unset default: no opt-in, no remote fetch.
  const { gateway } = makeGateway({ allowClientMetadataDocuments: undefined }, calls);
  const res = await authorize(gateway, META);
  assert.notEqual(res.status, 302);
  assert.deepEqual(calls, [], 'nothing is fetched');
});

test('the default is off: no opt-in option at all means no metadata fetch', async () => {
  const calls: FetchCall[] = [];
  const fakeFetch = (async (input: RequestInfo | URL) => {
    calls.push({ url: String(input) });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const gateway = createAgentGateway({
    site: { name: 'CIMD Inc', url: 'https://test.example' },
    auth: { keys: [{ key: 'secret-key', name: 'ben', scopes: ['read'] }], oauth: { fetch: fakeFetch } },
  });
  const res = await authorize(gateway, META);
  assert.equal(res.status, 401);
  assert.deepEqual(calls, [], 'nothing is fetched when the option is absent');
});

test('a host allowlist narrows which metadata hosts are trusted', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({ clientMetadataHosts: ['trusted.example'] }, calls);
  const res = await authorize(gateway, META);
  assert.notEqual(res.status, 302);
  assert.deepEqual(calls, [], 'an untrusted host is refused before any fetch');
});

// ---- Destination policy, bounded reads and uniform errors (CIMD-1) ----

const gatewayWithoutFetch = () => createAgentGateway({
  site: { name: 'CIMD Inc', url: 'https://test.example' },
  auth: { keys: [{ key: 'secret-key', name: 'ben', scopes: ['read'] }], oauth: { allowClientMetadataDocuments: true } },
  mcp: {
    tools: [{
      name: 'ping',
      inputSchema: { type: 'object' },
      scopes: ['read'],
      handler: () => ({ content: [{ type: 'text', text: 'pong' }] }),
    }],
  },
});

test('an oversized metadata document is cut off at the cap and the stream cancelled', async () => {
  let cancelled = false;
  let produced = 0;
  const chunk = new Uint8Array(8 * 1024).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= 512 * chunk.byteLength) return controller.close();
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const endless = (async () => new Response(stream, { status: 200 })) as typeof fetch;
  const { gateway } = makeGateway({ fetch: endless });
  const res = await authorize(gateway, META);
  assert.equal(res.status, 401);
  assert.equal((await res.json() as { error_description: string }).error_description, 'Could not fetch client metadata');
  assert.equal(cancelled, true, 'the body is cancelled once it exceeds the cap');
  // The read stops within one chunk of the cap; the stream itself may have
  // pulled one more chunk to refill its queue while our read was in flight.
  assert.ok(produced < 2 * 64 * 1024, `stopped early instead of draining the endless body (produced ${produced})`);
});

test('a document exactly at the cap is accepted, one byte over is not', async () => {
  const base = JSON.stringify({ client_id: META, redirect_uris: [REDIRECT] });
  const atCap = base + ' '.repeat(64 * 1024 - base.length);
  assert.equal(Buffer.byteLength(atCap), 64 * 1024);
  const exact = (async () => new Response(atCap, { status: 200 })) as typeof fetch;
  const { gateway } = makeGateway({ fetch: exact });
  assert.equal((await authorize(gateway, META)).status, 302);

  const over = (async () => new Response(atCap + ' ', { status: 200 })) as typeof fetch;
  const { gateway: gateway2 } = makeGateway({ fetch: over });
  assert.equal((await authorize(gateway2, META)).status, 401);
});

test('fetch failures are uniform and leak neither cause nor status', async () => {
  const marker = 'INTERNAL_MARKER_cimd_9d1';
  const refused = (async () => {
    throw new Error(`connect ECONNREFUSED 10.0.0.7:443 ${marker}`);
  }) as typeof fetch;
  const { gateway } = makeGateway({ fetch: refused });
  const res = await authorize(gateway, META);
  assert.equal(res.status, 401);
  const text = await res.text();
  assert.ok(!text.includes(marker));
  assert.ok(!text.includes('10.0.0.7'));
  assert.equal((JSON.parse(text) as { error_description: string }).error_description, 'Could not fetch client metadata');

  const unavailable = (async () => new Response(marker, { status: 503, statusText: marker })) as typeof fetch;
  const { gateway: gateway2 } = makeGateway({ fetch: unavailable });
  const res2 = await authorize(gateway2, META);
  const text2 = await res2.text();
  assert.equal(res2.status, 401);
  assert.ok(!text2.includes(marker));
  assert.ok(!text2.includes('503'), 'the upstream status is not disclosed');
});

test('the metadata fetch never follows redirects and carries a deadline signal', async () => {
  let init: RequestInit | undefined;
  const capture = (async (_input: RequestInfo | URL, options?: RequestInit) => {
    init = options;
    return new Response(JSON.stringify({ client_id: META, redirect_uris: [REDIRECT] }), { status: 200 });
  }) as typeof fetch;
  const { gateway } = makeGateway({ fetch: capture });
  assert.equal((await authorize(gateway, META)).status, 302);
  assert.equal(init?.redirect, 'error');
  assert.ok(init?.signal instanceof AbortSignal);
});

test('without a host fetch the default transport never opens a socket to a non-public address', async () => {
  // A bare TCP listener stands in for whatever is listening on loopback: if
  // the connection is attempted at all, the listener sees it. [::ffff:7f00:1]
  // is 127.0.0.1 in IPv6 form, so it is not caught by a literal hostname list -
  // only the address check at resolution time stops it.
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const res = await authorize(gatewayWithoutFetch(), `https://[::ffff:7f00:1]:${port}/oauth-client.json`);
    assert.equal(res.status, 401);
    const body = await res.json() as { error: string; error_description: string };
    assert.equal(body.error, 'invalid_client');
    assert.equal(body.error_description, 'Could not fetch client metadata');
    assert.equal(connections, 0, 'no connection is attempted to a non-public address');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
