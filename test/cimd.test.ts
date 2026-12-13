import test from 'node:test';
import assert from 'node:assert/strict';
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

test('a host allowlist narrows which metadata hosts are trusted', async () => {
  const calls: FetchCall[] = [];
  const { gateway } = makeGateway({ clientMetadataHosts: ['trusted.example'] }, calls);
  const res = await authorize(gateway, META);
  assert.notEqual(res.status, 302);
  assert.deepEqual(calls, [], 'an untrusted host is refused before any fetch');
});
