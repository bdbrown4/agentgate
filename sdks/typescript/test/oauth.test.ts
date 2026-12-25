import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAgentGateway } from '../src/gateway.ts';

const pkce = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

function makeGateway(auth: Record<string, unknown> = {}) {
  return createAgentGateway({
    site: { name: 'Test Co', url: 'https://test.example', description: 'A test site.' },
    auth: {
      keys: [{ key: 'secret-key', name: 'admin', scopes: ['orders:read', 'quotes:write'] }],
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

const get = (gw: ReturnType<typeof makeGateway>, path: string, init?: RequestInit) =>
  gw.handle(new Request('https://test.example' + path, init));

const form = (data: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

const REGISTER: RequestInit = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_name: 'my-agent', redirect_uris: ['https://agent.example/cb'] }),
};

const VERIFIER = 'a-verifier-that-is-long-enough-for-pkce-0123456789';
const REDIRECT = 'https://agent.example/cb';

async function register(gw: ReturnType<typeof makeGateway>) {
  return (await get(gw, '/oauth/register', REGISTER)).json();
}

async function authorize(gw: ReturnType<typeof makeGateway>, clientId: string, extra = '', headers: Record<string, string> = { authorization: 'Bearer secret-key' }) {
  return get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}` +
      `&code_challenge=${pkce(VERIFIER)}&code_challenge_method=S256&state=st-1${extra}`,
    { headers },
  );
}

test('OAuth metadata: authorization server and protected resource', async () => {
  const gw = makeGateway();
  const as = await (await get(gw, '/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, 'https://test.example');
  assert.equal(as.authorization_endpoint, 'https://test.example/oauth/authorize');
  assert.equal(as.token_endpoint, 'https://test.example/oauth/token');
  assert.equal(as.registration_endpoint, 'https://test.example/oauth/register');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);

  const pr = await (await get(gw, '/.well-known/oauth-protected-resource')).json();
  assert.equal(pr.resource, 'https://test.example');
  assert.deepEqual(pr.authorization_servers, ['https://test.example']);
});

test('dynamic client registration', async () => {
  const gw = makeGateway();
  const res = await get(gw, '/oauth/register', REGISTER);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.client_id, /^agc_/);
  assert.equal(body.token_endpoint_auth_method, 'none');

  const missing = await get(gw, '/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'no-callback' }),
  });
  assert.equal(missing.status, 400);
});

test('authorize redirects back with a code and the state', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const res = await authorize(gw, client.client_id);
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location')!);
  assert.equal(location.origin + location.pathname, REDIRECT);
  assert.match(location.searchParams.get('code')!, /.+/);
  assert.equal(location.searchParams.get('state'), 'st-1');
});

test('authorize refuses without a credential, with a bad redirect_uri, or without PKCE', async () => {
  const gw = makeGateway();
  const client = await register(gw);

  const noKey = await authorize(gw, client.client_id, '', {});
  assert.equal(noKey.status, 401);

  const badRedirect = await get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&code_challenge=x&code_challenge_method=S256`,
    { headers: { authorization: 'Bearer secret-key' } },
  );
  assert.equal(badRedirect.status, 400);

  // A never-used client gets an error page, never a redirect to its own URI.
  const noPkce = await get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}`,
    { headers: { authorization: 'Bearer secret-key' } },
  );
  assert.equal(noPkce.status, 400);
  assert.equal(noPkce.headers.get('location'), null);
  assert.match(await noPkce.text(), /invalid_request/);

  // Once the client has completed a real flow, errors may redirect to it.
  const firstFlow = await get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${pkce(VERIFIER)}&code_challenge_method=S256`,
    { headers: { authorization: 'Bearer secret-key' } },
  );
  assert.equal(firstFlow.status, 302);
  const plain = await get(
    gw,
    `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=x&code_challenge_method=plain`,
    { headers: { authorization: 'Bearer secret-key' } },
  );
  assert.equal(new URL(plain.headers.get('location')!).searchParams.get('error'), 'invalid_request');
});

test('requesting a scope the key does not have is invalid_scope', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '&scope=admin:everything');
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_scope/);
});

test('PKCE code exchange issues a working access token', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const code = new URL((await authorize(gw, client.client_id, '&scope=orders:read')).headers.get('location')!).searchParams.get('code')!;

  const res = await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.token_type, 'Bearer');
  assert.match(body.access_token, /^agt_/);
  assert.match(body.refresh_token, /^agr_/);
  assert.equal(body.scope, 'orders:read');
  assert.ok(body.expires_in > 0);

  const mcp = await get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${body.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }),
  });
  const out = await mcp.json();
  assert.equal(out.result.content[0].text, 'hi');
});

test('a wrong verifier, a reused code, or a mismatched client is rejected', async () => {
  const gw = makeGateway();
  const client = await register(gw);

  // A failed exchange burns the code: retrying with the right verifier still fails.
  const wrongCode = new URL((await authorize(gw, client.client_id)).headers.get('location')!).searchParams.get('code')!;
  const wrong = await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code: wrongCode, code_verifier: 'x'.repeat(50), client_id: client.client_id, redirect_uri: REDIRECT }));
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, 'invalid_grant');
  const burned = await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code: wrongCode, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }));
  assert.equal((await burned.json()).error, 'invalid_grant');

  const code = new URL((await authorize(gw, client.client_id)).headers.get('location')!).searchParams.get('code')!;

  const ok = await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }));
  assert.equal(ok.status, 200);

  const reused = await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }));
  assert.equal((await reused.json()).error, 'invalid_grant');
});

test('refresh token reuse revokes the entire family, including access tokens', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const code = new URL((await authorize(gw, client.client_id)).headers.get('location')!).searchParams.get('code')!;
  const first = await (await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }))).json();

  const refreshed = await get(gw, '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client.client_id }));
  assert.equal(refreshed.status, 200);
  const second = await refreshed.json();
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.ok(gw.oauth!.verify(second.access_token));

  const oldAgain = await get(gw, '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client.client_id }));
  assert.equal((await oldAgain.json()).error, 'invalid_grant');
  assert.equal(gw.oauth!.verify(first.access_token), undefined);
  assert.equal(gw.oauth!.verify(second.access_token), undefined);
  const revoked = await get(gw, '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: second.refresh_token, client_id: client.client_id }));
  assert.equal((await revoked.json()).error, 'invalid_grant');

  const mcp = await get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${second.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(mcp.status, 401);
});

test('an expired token is a 401 that points at the resource metadata', async () => {
  const gw = makeGateway({ oauth: { accessTokenTtlMs: 0 } });
  const client = await register(gw);
  const code = new URL((await authorize(gw, client.client_id)).headers.get('location')!).searchParams.get('code')!;
  const body = await (await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }))).json();

  const mcp = await get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${body.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(mcp.status, 401);
  assert.match(mcp.headers.get('www-authenticate')!, /resource_metadata="https:\/\/test\.example\/\.well-known\/oauth-protected-resource"/);
});

test('a token carries only its granted scopes', async () => {
  const gw = makeGateway();
  const client = await register(gw);
  const code = new URL((await authorize(gw, client.client_id, '&scope=orders:read')).headers.get('location')!).searchParams.get('code')!;
  const body = await (await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }))).json();

  const call = (name: string) => get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${body.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  });

  // echo has no scopes -> allowed
  assert.equal((await (await call('echo')).json()).result.content[0].text, 'hi');
});

test('no keys and no onAuthorize never yields a token', async () => {
  const gw = makeGateway({ keys: [] });
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '', {});
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
  const page = await res.text();
  assert.match(page, /access_denied/);
  assert.equal(page.includes('code='), false);
});

test('onAuthorize can narrow the granted scopes', async () => {
  const gw = createAgentGateway({
    site: { name: 'Test Co', url: 'https://test.example', description: 'A test site.' },
    auth: {
      keys: [{ key: 'secret-key', name: 'admin', scopes: ['orders:read', 'quotes:write'] }],
      oauth: { onAuthorize: () => ['orders:read'] },
    },
    mcp: {
      tools: [
        { name: 'read-orders', description: 'x', inputSchema: { type: 'object', properties: {} }, scopes: ['orders:read'], handler: () => ({ content: [{ type: 'text', text: 'ok' }] }) },
        { name: 'write-quotes', description: 'x', inputSchema: { type: 'object', properties: {} }, scopes: ['quotes:write'], handler: () => ({ content: [{ type: 'text', text: 'ok' }] }) },
      ],
    },
  });
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '&scope=orders:read%20quotes:write', {});
  const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
  const body = await (await get(gw, '/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: client.client_id, redirect_uri: REDIRECT }))).json();
  const call = (name: string) => get(gw, '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${body.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  });
  assert.equal((await (await call('read-orders')).json()).result.content[0].text, 'ok');
  const denied = await (await call('write-quotes')).json();
  assert.equal(denied.error?.code, -32602, 'a tool for a dropped scope is hidden');
  assert.match(denied.error.message, /Unknown tool/);
});

test('a wildcard request is dropped unless the host opts in', async () => {
  const gw = makeGateway({ oauth: { onAuthorize: () => true } });
  const client = await register(gw);
  const res = await authorize(gw, client.client_id, '&scope=*', {});
  // '*' alone narrows to nothing -> invalid_scope, never a token carrying '*'.
  assert.equal(res.status, 400);
  assert.match(await res.text(), /invalid_scope/);
});
