import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentGateway } from '../src/gateway.ts';
import type { OAuthOptions } from '../src/types.ts';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createPostgresStore } from '../src/state/postgres.ts';
import { createRedisStore } from '../src/state/redis.ts';

const site = { name: 'Shop', url: 'https://shop.example' };
const redirect = 'https://client.example/callback';
const verifier = 'fixture-for-an-authorization-code-roundtrip-1234567890';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const gateway = (state?: StateStore, oauth: OAuthOptions = {}, audience?: string) => createAgentGateway({
  site, state, auth: {
    audience, required: true, keys: [{ key: 'fixture', scopes: ['catalog:read'] }],
    oauth: { store: state, onAuthorize: () => ({ subject: 'reader' }), onRefresh: () => true, ...oauth },
  },
});
type Gateway = ReturnType<typeof gateway>;

const registration = (gw: Gateway) => gw.handle(new Request(site.url + '/oauth/register', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_name: 'Reader', redirect_uris: [redirect] }),
}));

async function register(gw: Gateway): Promise<string> {
  const response = await registration(gw);
  assert.equal(response.status, 201);
  return (await response.json()).client_id;
}

const authorize = (gw: Gateway, client_id: string, response_type = 'code', key?: string) => {
  const query = new URLSearchParams({
    response_type, client_id, redirect_uri: redirect, code_challenge_method: 'S256',
    code_challenge: challenge, scope: 'catalog:read',
  });
  return gw.handle(new Request(site.url + '/oauth/authorize?' + query, key ? { headers: { 'x-api-key': key } } : {}));
};

async function grant(gw: Gateway, id: string, key?: string) {
  const res = await authorize(gw, id, 'code', key);
  assert.equal(res.status, 302);
  const code = new URL(res.headers.get('location')!).searchParams.get('code');
  assert.ok(code);
  return { grant_type: 'authorization_code', client_id: id, code, code_verifier: verifier, redirect_uri: redirect };
}

const exchange = (gw: Gateway, fields: Record<string, string>) => gw.handle(new Request(site.url + '/oauth/token', {
  method: 'POST', body: new URLSearchParams(fields),
}));

const renew = (client_id: string, refresh_token: string) => ({ grant_type: 'refresh_token', client_id, refresh_token });

const listTools = (gw: Gateway, token: string) => gw.handle(new Request(site.url + '/mcp', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
}), { remoteAddress: '192.0.2.1' });

async function once(a: Gateway, b: Gateway, fields: Record<string, string>) {
  const results = await Promise.all([exchange(a, fields), exchange(b, fields)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal((await results.find(r => !r.ok)!.json()).error, 'invalid_grant');
  return results.find(r => r.ok)!.json();
}

async function roundTrip(first: StateStore, second: StateStore) {
  const a = gateway(first);
  const b = gateway(second);
  const id = await register(a);
  const code = await grant(b, id);
  const previous = await authorize(a, id, 'unsupported');
  assert.equal(previous.status, 302, 'completed authorizations are visible to both instances');
  assert.equal((await first.list()).some(key => key.includes(code.code)), false);
  const issued = await once(a, b, code);
  const owner = (await b.oauth!.verifyAsync(issued.access_token))?.id;
  assert.match(owner!, /^oauth:[\w-]{43}$/);
  const raced = await once(a, b, renew(id, issued.refresh_token));
  assert.equal(await a.oauth!.verifyAsync(raced.access_token), undefined, 'parallel replay revokes the winning pair');
  assert.equal((await exchange(b, renew(id, raced.refresh_token))).status, 400);

  const fresh = await (await exchange(a, await grant(b, id))).json();
  const freshOwner = (await b.oauth!.verifyAsync(fresh.access_token))?.id;
  assert.equal(freshOwner, owner, 'a new consent by the same account retains ownership');
  const pair = await (await exchange(b, renew(id, fresh.refresh_token))).json();
  const snapshot = await second.list();
  assert.equal(snapshot.some(key => key.includes(pair.access_token) || key.includes(pair.refresh_token)), false);
  const restarted = gateway(second);
  const principal = await restarted.oauth!.verifyAsync(pair.access_token);
  assert.equal(principal?.id, freshOwner);
  assert.deepEqual(principal?.scopes, ['catalog:read']);
  const response = await listTools(restarted, pair.access_token);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result.tools, []);
  if (first instanceof MemoryStore) assert.deepEqual(a.oauth!.verify(pair.access_token), principal);
  else assert.throws(() => a.oauth!.verify(pair.access_token), /verifyAsync/);
  return pair.access_token as string;
}

test('memory: gateways share registrations, tokens and single-use grants', async () => {
  const state = new MemoryStore();
  await roundTrip(state, state);
});

test('approvals for the same client isolate keys and quotas and recheck the approving key', async () => {
  const state = new MemoryStore();
  const make = (...keys: string[]) => createAgentGateway({
    site, auth: {
      oauth: { store: state },
      keys: keys.map(key => ({ key, name: 'Reader', scopes: ['catalog:read'] })),
    },
    rateLimit: { max: 1, store: state },
  });
  const issuer = createAgentGateway({
    site, auth: {
      oauth: { store: state },
      keys: ['first', 'second'].map(key => ({ key, name: 'Reader', scopes: ['catalog:read'] })),
    },
  });
  const api = make('first', 'second');
  const id = await register(issuer);
  const request = async (key: string) => (await exchange(issuer, await grant(issuer, id, key))).json();
  const one = await request('first');
  const two = await request('second');
  const again = await request('first');
  const owner = async (token: string) => (await api.oauth!.verifyAsync(token))!.id;
  assert.notEqual(await owner(one.access_token), await owner(two.access_token));
  assert.equal(await owner(one.access_token), await owner(again.access_token));
  assert.equal((await listTools(api, one.access_token)).status, 200);
  assert.equal((await listTools(api, two.access_token)).status, 200);
  const pending = await grant(issuer, id, 'first');
  const removed = make('second');
  assert.equal((await exchange(removed, renew(id, one.refresh_token))).status, 400);
  assert.equal(await issuer.oauth!.verifyAsync(one.access_token), undefined);
  assert.ok(await issuer.oauth!.verifyAsync(two.access_token));
  const changed = createAgentGateway({
    site, auth: { oauth: { store: state }, keys: [
      { key: 'first', scopes: ['another'] }, { key: 'second', scopes: ['catalog:read'] },
    ] },
  });
  assert.equal((await exchange(changed, pending)).status, 400);
  assert.equal((await exchange(changed, renew(id, again.refresh_token))).status, 400);
});

test('custom consent binds a subject to a client and revalidates it without extending privileges', async () => {
  const state = new MemoryStore();
  let subject = 'member-a';
  let allowed = true;
  const issuer = gateway(state, {
    onAuthorize: () => ({ subject, scopes: ['catalog:read', 'another'] }),
    onRefresh: decision => {
      assert.deepEqual(decision, { clientId: id, subject: 'member-a', scopes: ['catalog:read'] });
      return allowed;
    },
  });
  const id = await register(issuer);
  const request = async (clientId: string) => (await exchange(issuer, await grant(issuer, clientId))).json();
  const owner = (token: string) => issuer.oauth!.verify(token)!.id;
  const first = await request(id);
  assert.equal(first.scope, 'catalog:read');
  assert.equal(owner(first.access_token), owner((await request(id)).access_token));
  assert.notEqual(owner(first.access_token), owner((await request(await register(issuer))).access_token));
  subject = 'member-b';
  const second = await request(id);
  assert.notEqual(owner(first.access_token), owner(second.access_token));
  const rotated = await (await exchange(issuer, renew(id, first.refresh_token))).json();
  assert.equal(owner(rotated.access_token), owner(first.access_token));
  allowed = false;
  assert.equal((await exchange(issuer, renew(id, rotated.refresh_token))).status, 400);
  assert.equal(issuer.oauth!.verify(first.access_token), undefined);
  assert.ok(issuer.oauth!.verify(second.access_token));
  subject = ' ';
  const denied = new URL((await authorize(issuer, id)).headers.get('location')!);
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.equal(denied.searchParams.has('code'), false);
});

test('legacy consent is grant-isolated and access-only even with a renewal hook', async () => {
  for (const decision of [true, ['catalog:read']]) {
    const gw = gateway(undefined, {
      onAuthorize: () => decision,
      onRefresh: () => assert.fail('renewal requires a stable subject'),
    });
    const clientId = await register(gw);
    const authorizeAgain = async () => {
      const pair = await (await exchange(gw, await grant(gw, clientId))).json();
      assert.equal('refresh_token' in pair, false);
      return gw.oauth!.verify(pair.access_token)!.id;
    };
    assert.notEqual(await authorizeAgain(), await authorizeAgain());
  }
});

test('access-only consent omits refresh from discovery, registration and token responses', async () => {
  for (const options of [{ onRefresh: undefined }, { refreshTokenTtlMs: 0 }]) {
    const gw = gateway(undefined, options);
    assert.deepEqual(gw.oauth!.authorizationServerMetadata().grant_types_supported, ['authorization_code']);
    const { client_id, grant_types } = await (await registration(gw)).json();
    assert.deepEqual(grant_types, ['authorization_code']);
    const issued = await (await exchange(gw, await grant(gw, client_id))).json();
    assert.ok(gw.oauth!.verify(issued.access_token));
    assert.equal('refresh_token' in issued, false);
  }
});

test('a grant cannot outlive its absolute deadline, even with repeated rotation', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const state = new MemoryStore({ now: () => now });
  const gw = gateway(state, { refreshTokenTtlMs: 1000, refreshFamilyTtlMs: 2400 });
  const id = await register(gw);
  let pair = await (await exchange(gw, await grant(gw, id))).json();
  for (now of [900, 1800, 2300]) {
    pair = await (await exchange(gw, renew(id, pair.refresh_token))).json();
    assert.ok(gw.oauth!.verify(pair.access_token));
  }
  now = 2400;
  assert.equal(gw.oauth!.verify(pair.access_token), undefined);
  assert.equal((await exchange(gw, renew(id, pair.refresh_token))).status, 400);
});

test('legacy client-only grants require new consent even when their registration remains live', async () => {
  const state = new MemoryStore();
  const gw = gateway(state);
  const clientId = await register(gw);
  const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
  const record = { clientId, audience: [site.url], scopes: ['catalog:read'], expiresAt: Date.now() + 10_000 };
  for (const [kind, handle] of [['access', 'agt_old'], ['refresh', 'agr_old'], ['code', 'agcode_old']]) {
    await state.set(`oauth:${hash(site.url)}:${kind}:${hash(handle)}`, { ...record, codeChallenge: challenge, redirectUri: redirect });
  }
  assert.equal(gw.oauth!.verify('agt_old'), undefined);
  assert.equal(await gw.oauth!.verifyAsync('agt_old'), undefined);
  assert.equal((await exchange(gw, renew(clientId, 'agr_old'))).status, 400);
  const current = await grant(gw, clientId);
  assert.equal((await exchange(gw, { ...current, code: 'agcode_old' })).status, 400);
  assert.equal((await exchange(gw, current)).status, 200);
});

test('a top-level store alone preserves private, synchronous OAuth verification', async () => {
  const state = Object.assign(new MemoryStore(), { takeIsAtomic: false });
  const a = gateway(state, { store: undefined });
  const id = await register(a);
  const pair = await (await exchange(a, await grant(a, id))).json();
  assert.match(a.oauth!.verify(pair.access_token)!.id, /^oauth:[\w-]{43}$/);
  assert.equal(await gateway(state, { store: undefined }).oauth!.verifyAsync(pair.access_token), undefined);
  assert.deepEqual(await state.list(), []);
});

test('OAuth quotas distinguish same-IP clients and survive token refresh across gateways', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const state = new MemoryStore();
  const issuer = gateway(state);
  const api = createAgentGateway({
    site, state, auth: { required: true, oauth: { store: state } }, rateLimit: { store: state, max: 1 },
  });
  const id = await register(issuer);
  const other = await register(issuer);
  const a = await (await exchange(issuer, await grant(issuer, id))).json();
  const b = await (await exchange(issuer, await grant(issuer, other))).json();
  assert.equal((await listTools(api, a.access_token)).status, 200);
  assert.equal((await listTools(api, b.access_token)).status, 200);
  const refreshed = await exchange(issuer, { grant_type: 'refresh_token', client_id: id, refresh_token: a.refresh_token });
  assert.equal(refreshed.status, 200);
  const { access_token } = await refreshed.json();
  assert.notEqual(access_token, a.access_token);
  assert.equal((await listTools(api, access_token)).status, 429);
});

test('sqlite: two connections share OAuth and a reopened database recognizes an issued token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-oauth-'));
  const file = join(dir, 'shared.db');
  try {
    const a = new DatabaseSync(file);
    const b = new DatabaseSync(file);
    let token: string;
    try {
      token = await roundTrip(createSqliteStore(a), createSqliteStore(b));
    } finally {
      b.close();
      a.close();
    }
    const reopened = new DatabaseSync(file);
    try {
      assert.ok(await gateway(createSqliteStore(reopened)).oauth!.verifyAsync(token));
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OAuth requires atomic take even on a custom store', () => {
  const state = Object.assign(new MemoryStore(), { takeIsAtomic: false });
  assert.throws(() => gateway(state), /atomic take/);
});

test('issuer namespace and resource audience isolate records in one store', async () => {
  const state = new MemoryStore();
  const a = gateway(state);
  const b = gateway(state, { issuer: 'https://other.example' });
  const id = await register(a);
  assert.equal((await authorize(b, id)).status, 401);
  const fields = await grant(a, id);
  assert.equal((await exchange(b, fields)).status, 400);
  const issued = await (await exchange(a, fields)).json();
  assert.ok(await a.oauth!.verifyAsync(issued.access_token));
  assert.equal(await b.oauth!.verifyAsync(issued.access_token), undefined);
  assert.equal(await gateway(state, {}, 'https://other.example').oauth!.verifyAsync(issued.access_token), undefined);
});

test('OAuth expiry is enforced for registrations, codes, access tokens and refresh tokens', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const state = new MemoryStore({ now: () => now });
  const a = gateway(state, { codeTtlMs: 50, accessTokenTtlMs: 75, refreshTokenTtlMs: 125 });
  const b = gateway(state);
  const id = await register(a);
  const code = await grant(a, id);
  const issued = await (await exchange(a, await grant(a, id))).json();
  now = 50;
  assert.equal((await exchange(b, code)).status, 400);
  assert.ok(await b.oauth!.verifyAsync(issued.access_token));
  now = 75;
  assert.equal(await b.oauth!.verifyAsync(issued.access_token), undefined);
  now = 125;
  assert.equal((await exchange(b, { grant_type: 'refresh_token', refresh_token: issued.refresh_token, client_id: id })).status, 400);
  now = 24 * 3600_000;
  assert.equal((await authorize(b, id)).status, 401);
});

test('registration capacity preserves live clients, then recovers without carrying over grants', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const state = new MemoryStore({ now: () => now });
  const a = gateway(state);
  const b = gateway(state);
  const id = await register(a);
  const original = await (await exchange(b, await grant(b, id))).json();
  for (let n = 1; n < 1000; n++) await register(n % 2 ? a : b);
  assert.equal((await registration(b)).status, 429);
  assert.equal((await state.list()).filter(key => /:client:\d+$/.test(key)).length, 1000);
  assert.equal((await authorize(a, id)).status, 302);
  const rotated = await exchange(a, renew(id, original.refresh_token));
  assert.equal(rotated.status, 200);
  now = 24 * 3600_000;
  const last = await register(b);
  assert.equal((await authorize(a, id)).status, 401);
  assert.equal((await exchange(a, renew(id, (await rotated.json()).refresh_token))).status, 400);
  assert.equal((await authorize(a, last, 'unsupported')).status, 400);
  assert.equal((await authorize(a, last)).status, 302);
});

test('shared metadata cache honors each gateway’s explicit opt-in and host policy', async () => {
  const state = new MemoryStore();
  const id = 'https://client.example/oauth.json';
  let reads = 0;
  const options: OAuthOptions = { allowClientMetadataDocuments: true, fetch: async () => {
    reads++;
    return Response.json({ client_id: id, redirect_uris: [redirect] });
  } };
  await grant(gateway(state, options), id);
  await grant(gateway(state, options), id);
  assert.equal(reads, 1);
  assert.equal((await authorize(gateway(state), id)).status, 401);
  assert.equal((await authorize(gateway(state, { ...options, clientMetadataHosts: [] }), id)).status, 401);
});

const require = createRequire(import.meta.url);
const redisUrl = process.env.AGENTGATE_TEST_REDIS_URL;
const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;
test('redis: OAuth across two clients', { skip: !redisUrl }, async () => {
  const { createClient } = require('redis');
  const clients = [createClient({ url: redisUrl }), createClient({ url: redisUrl })];
  const prefix = `agentgate-test:oauth:${process.pid}:${Date.now()}:`;
  try {
    await Promise.all(clients.map(client => client.connect()));
    const [a, b] = clients.map(client => createRedisStore(client, { prefix }));
    try {
      await roundTrip(a, b);
    } finally {
      await a.clear();
    }
  } finally {
    for (const client of clients) if (client.isOpen) client.destroy();
  }
});

test('postgres: OAuth across two connections', { skip: !postgresUrl }, async () => {
  const { Client } = require('pg');
  const table = `agentgate_oauth_${process.pid}_${Date.now()}`;
  const clients = [new Client({ connectionString: postgresUrl }), new Client({ connectionString: postgresUrl })];
  try {
    await Promise.all(clients.map(client => client.connect()));
    const [a, b] = clients.map(client => createPostgresStore(client, { table }));
    await roundTrip(a, b);
  } finally {
    await clients[0].query(`DROP TABLE IF EXISTS ${table}`).catch(() => {});
    await Promise.all(clients.map(client => client.end()));
  }
});
