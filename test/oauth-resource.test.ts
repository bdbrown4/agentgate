import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAgentGateway } from '../src/gateway.ts';

const pkce = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

function makeGateway(auth: Record<string, unknown> = {}) {
  return createAgentGateway({
    site: { name: 'Test Co', url: 'https://test.example', description: 'A test site.' },
    auth: {
      keys: [{ key: 'secret-key', name: 'admin', scopes: ['orders:read'] }],
      oauth: {},
      ...auth,
    },
    mcp: {
      tools: [{
        name: 'echo',
        description: 'Echo back.',
        public: true,
        inputSchema: { type: 'object', properties: {} },
        handler: () => ({ content: [{ type: 'text', text: 'hi' }] }),
      }],
    },
  });
}

type Gw = ReturnType<typeof makeGateway>;

const get = (gw: Gw, path: string, init?: RequestInit) => gw.handle(new Request('https://test.example' + path, init));

const form = (data: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

const VERIFIER = 'a-verifier-that-is-long-enough-for-pkce-0123456789';
const REDIRECT = 'https://agent.example/cb';

async function register(gw: Gw) {
  return (
    await get(gw, '/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'my-agent', redirect_uris: [REDIRECT] }),
    })
  ).json();
}

async function authorize(gw: Gw, clientId: string, extra = '') {
  return get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}` +
      `&code_challenge=${pkce(VERIFIER)}&code_challenge_method=S256${extra}`,
    { headers: { authorization: 'Bearer secret-key' } },
  );
}

const codeFrom = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('code')!;

test('authorize rejects a resource parameter this server does not serve (RFC 8707)', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '&resource=https%3A%2F%2Fother.example');
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_target/);
});

test('authorize accepts a resource naming this server', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '&resource=https%3A%2F%2Ftest.example');
  assert.equal(res.status, 302);
  assert.match(codeFrom(res), /.+/);
});

test('token exchange rejects a resource that differs from the code binding', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const code = codeFrom(await authorize(gw, client.client_id, '&resource=https%3A%2F%2Ftest.example'));
  const res = await get(
    gw,
    '/oauth/token',
    form({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      resource: 'https://other.example',
    }),
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_target');
});

test('a configured audience replaces the default resource everywhere', async () => {
  const gw = makeGateway({ audience: 'https://api.test.example' });
  const pr = await (await get(gw, '/.well-known/oauth-protected-resource')).json();
  assert.equal(pr.resource, 'https://api.test.example');

  const client = await register(gw);
  const bad = await authorize(gw, client.client_id, '&resource=https%3A%2F%2Ftest.example');
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /invalid_target/);

  const good = await authorize(gw, client.client_id, '&resource=https%3A%2F%2Fapi.test.example');
  assert.equal(good.status, 302);
});

test('a token minted with a resource parameter still works end to end', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const code = codeFrom(await authorize(gw, client.client_id, '&scope=orders:read&resource=https%3A%2F%2Ftest.example'));
  const token = await (
    await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }))
  ).json();
  const mcp = await get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }),
  });
  assert.equal((await mcp.json()).result.content[0].text, 'hi');
});
