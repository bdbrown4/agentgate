import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import type { Authenticator } from '../src/types.ts';
import { authenticate } from '../src/middleware.ts';
import { jwtAuthenticator } from '../src/auth/jwt.ts';
import { introspectionAuthenticator } from '../src/auth/introspection.ts';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';

// ── helpers ───────────────────────────────────────────────────────────

const { subtle } = webcrypto;

function b64url(input: string | Uint8Array): string {
  return Buffer.from(input).toString('base64url');
}

async function rsaPair() {
  return (await subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
}

async function ecPair() {
  return (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
}

async function signRs256(pair: CryptoKeyPair, header: object, claims: object): Promise<string> {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(claims));
  const sig = await subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, Buffer.from(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

async function signEs256(pair: CryptoKeyPair, header: object, claims: object): Promise<string> {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(claims));
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, Buffer.from(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

function withBearer(token: string): Request {
  return new Request('http://localhost/', { headers: { authorization: `Bearer ${token}` } });
}

const ISSUER = 'https://id.example';
const AUDIENCE = 'https://gateway.example';
const NOW = Math.floor(Date.now() / 1000);

function baseClaims(extra: object = {}): object {
  return { iss: ISSUER, sub: 'user-1', aud: AUDIENCE, iat: NOW, exp: NOW + 300, ...extra };
}

// ── the authenticator chain ──────────────────────────────────────────

describe('authenticator chain', () => {
  it('tries authenticators in order and returns the first principal', async () => {
    const order: string[] = [];
    const first: Authenticator = {
      authenticate: () => {
        order.push('first');
        return undefined;
      },
    };
    const second: Authenticator = {
      authenticate: (req) => {
        order.push('second');
        const token = req.headers.get('authorization')?.replace(/^Bearer /, '');
        return token === 'good' ? { id: 'custom:1', name: 'custom', scopes: ['read'], anonymous: false } : undefined;
      },
    };
    const out = await authenticate(withBearer('good'), { authenticators: [first, second] });
    assert.deepEqual(order, ['first', 'second']);
    assert.ok('principal' in out);
    assert.equal(out.principal.id, 'custom:1');
  });

  it('awaits async authenticators', async () => {
    const slow: Authenticator = {
      authenticate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { id: 'slow:1', name: 'slow', scopes: [], anonymous: false };
      },
    };
    const out = await authenticate(withBearer('x'), { authenticators: [slow] });
    assert.ok('principal' in out);
    assert.equal(out.principal.id, 'slow:1');
  });

  it('still rejects when no authenticator claims the request', async () => {
    const out = await authenticate(withBearer('nope'), {
      authenticators: [{ authenticate: () => undefined }],
    });
    assert.ok('response' in out);
    assert.equal(out.response.status, 401);
  });

  it('API keys win over later authenticators', async () => {
    let reached = false;
    const out = await authenticate(
      new Request('http://localhost/', { headers: { 'x-api-key': 'secret-key' } }),
      {
        keys: [{ key: 'secret-key', name: 'Ben' }],
        authenticators: [
          {
            authenticate: () => {
              reached = true;
              return { id: 'other', name: 'other', scopes: [], anonymous: false };
            },
          },
        ],
      },
    );
    assert.ok('principal' in out);
    assert.equal(out.principal.name, 'Ben');
    assert.equal(reached, false);
  });
});

// ── JWT via JWKS ─────────────────────────────────────────────────────

describe('jwt authenticator', () => {
  it('accepts a valid RS256 token and maps claims to a principal', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const token = await signRs256(pair, { alg: 'RS256', kid: 'k1', typ: 'JWT' }, baseClaims({ scope: 'tools:read tools:write', name: 'Ben' }));
    const principal = await authenticator.authenticate(withBearer(token));
    assert.ok(principal);
    assert.equal(principal.id, `jwt:${ISSUER}#user-1`);
    assert.equal(principal.name, 'Ben');
    assert.deepEqual(principal.scopes, ['tools:read', 'tools:write']);
    assert.equal(principal.anonymous, false);
  });

  it('accepts an ES256 token', async () => {
    const pair = await ecPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'ec1', alg: 'ES256', use: 'sig' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const token = await signEs256(pair, { alg: 'ES256', kid: 'ec1' }, baseClaims());
    const principal = await authenticator.authenticate(withBearer(token));
    assert.ok(principal);
    assert.equal(principal.id, `jwt:${ISSUER}#user-1`);
  });

  it('rejects a valid token minted for a different audience (RFC 8707)', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const token = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims({ aud: 'https://other-service.example' }));
    assert.equal(await authenticator.authenticate(withBearer(token)), undefined);
  });

  it('rejects expired and not-yet-valid tokens', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const expired = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims({ exp: NOW - 60 }));
    const early = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims({ nbf: NOW + 120 }));
    assert.equal(await authenticator.authenticate(withBearer(expired)), undefined);
    assert.equal(await authenticator.authenticate(withBearer(early)), undefined);
  });

  it('rejects alg none and an HS256 token signed with the public key bytes', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const none = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify(baseClaims()))}.`;
    assert.equal(await authenticator.authenticate(withBearer(none)), undefined);

    // Classic key-confusion: sign HS256 using the RSA public key as the HMAC secret.
    const { createHmac } = await import('node:crypto');
    const h = b64url(JSON.stringify({ alg: 'HS256', kid: 'k1' }));
    const p = b64url(JSON.stringify(baseClaims()));
    const mac = createHmac('sha256', JSON.stringify(jwk)).update(`${h}.${p}`).digest('base64url');
    assert.equal(await authenticator.authenticate(withBearer(`${h}.${p}.${mac}`)), undefined);
  });

  it('rejects a token signed by a different key', async () => {
    const pair = await rsaPair();
    const other = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const token = await signRs256(other, { alg: 'RS256', kid: 'k1' }, baseClaims());
    assert.equal(await authenticator.authenticate(withBearer(token)), undefined);
  });

  it('reads Entra-style scp and roles claims when scope is absent', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [jwk] }, audience: AUDIENCE });
    const scp = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims({ scp: 'read write' }));
    assert.deepEqual((await authenticator.authenticate(withBearer(scp)))?.scopes, ['read', 'write']);
    const roles = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims({ roles: ['admin', 'auditor'] }));
    assert.deepEqual((await authenticator.authenticate(withBearer(roles)))?.scopes, ['admin', 'auditor']);
  });

  it('bounds cold JWKS retrieval, shares failure backoff and recovers after the deadline', async t => {
    let now = NOW * 1000;
    t.mock.method(Date, 'now', () => now);
    const pair = await ecPair();
    const keys = [{ ...await subtle.exportKey('jwk', pair.publicKey), kid: 'current' }];
    const token = await signEs256(pair, { alg: 'ES256', kid: 'current' }, baseClaims());
    let calls = 0;
    let signal: AbortSignal | undefined;
    const auth = jwtAuthenticator({
      issuer: ISSUER, audience: AUDIENCE, jwksUri: ISSUER + '/keys', jwksMaxBytes: 1024, jwksTimeoutMs: 100,
      fetch: async (_, init) => {
        calls++;
        signal = init?.signal ?? undefined;
        if (calls === 1) return new Response(new ReadableStream());
        if (calls === 2) return new Response(' '.repeat(1025));
        return Response.json({ keys });
      },
    });
    const read = async () => auth.authenticate(withBearer(token));
    await Promise.all([assert.rejects(read, /timed out/), assert.rejects(read, /timed out/)]);
    assert.ok(signal?.aborted);
    await assert.rejects(read, /timed out/);
    assert.equal(calls, 1);
    now += 5001;
    await assert.rejects(read, /oversized/i);
    now += 5001;
    assert.ok(await read());
    assert.equal(calls, 3);
  });

  it('fetches the JWKS once and reuses it', async () => {
    const pair = await rsaPair();
    const jwk = { ...(await subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256' };
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwksUri: 'https://id.example/jwks', audience: AUDIENCE, fetch: fetchImpl });
    const token = await signRs256(pair, { alg: 'RS256', kid: 'k1' }, baseClaims());
    assert.ok(await authenticator.authenticate(withBearer(token)));
    assert.ok(await authenticator.authenticate(withBearer(token)));
    assert.equal(fetches, 1);
  });

  it('refreshes a new signing key once across concurrent requests, then cools down', async () => {
    const before = await ecPair();
    const after = await ecPair();
    const previous = { ...await subtle.exportKey('jwk', before.publicKey), kid: 'previous' };
    const current = { ...await subtle.exportKey('jwk', after.publicKey), kid: 'current' };
    let fetches = 0;
    const reader = jwtAuthenticator({
      issuer: ISSUER, audience: AUDIENCE, jwksUri: ISSUER + '/jwks',
      fetch: async () => {
        fetches++;
        await new Promise(resolve => setTimeout(resolve, 5));
        return Response.json({ keys: fetches === 1 ? [previous] : [previous, current] });
      },
    });
    const old = await signEs256(before, { alg: 'ES256', kid: 'previous' }, baseClaims());
    const fresh = await signEs256(after, { alg: 'ES256', kid: 'current' }, baseClaims());
    const future = await signEs256(after, { alg: 'ES256', kid: 'future' }, baseClaims());
    assert.ok(await reader.authenticate(withBearer(old)));
    assert.equal(fetches, 1);
    const results = await Promise.all(Array.from({ length: 6 }, () => reader.authenticate(withBearer(fresh))));
    assert.ok(results.every(p => p?.id === 'jwt:' + ISSUER + '#user-1'));
    assert.equal(await reader.authenticate(withBearer(future)), undefined);
    assert.ok(await reader.authenticate(withBearer(old)));
    assert.equal(fetches, 2);
  });

  it('keeps the last usable JWKS on a failed refresh and never refreshes inline keys', async () => {
    const pair = await ecPair();
    const jwk = await subtle.exportKey('jwk', pair.publicKey);
    const keys = [{ ...jwk, kid: 'first' }, jwk];
    const first = await signEs256(pair, { alg: 'ES256', kid: 'first' }, baseClaims());
    const later = await signEs256(pair, { alg: 'ES256', kid: 'later' }, baseClaims());
    let calls = 0;
    const config = { issuer: ISSUER, audience: AUDIENCE, jwksUri: ISSUER + '/keys',
      fetch: async () => ++calls === 1 ? Response.json({ keys }) : new Response(null, { status: 503 }) };
    const reader = jwtAuthenticator(config);
    assert.ok(await reader.authenticate(withBearer(first)));
    const misses = await Promise.all(Array.from({ length: 4 }, () => reader.authenticate(withBearer(later))));
    assert.deepEqual(misses, [undefined, undefined, undefined, undefined]);
    assert.ok(await reader.authenticate(withBearer(first)));
    assert.equal(await reader.authenticate(withBearer(later)), undefined);
    const inline = jwtAuthenticator({ ...config, jwks: { keys } });
    assert.equal(await inline.authenticate(withBearer(later)), undefined);
    assert.equal(calls, 2);
  });

  it('returns 401 for unknown key IDs during a JWKS outage with gateway quotas enabled', async () => {
    const pair = await ecPair();
    const keys = [{ ...await subtle.exportKey('jwk', pair.publicKey), kid: 'active' }];
    const valid = await signEs256(pair, { alg: 'ES256', kid: 'active' }, baseClaims());
    const other = await signEs256(pair, { alg: 'ES256', kid: 'next' }, baseClaims());
    let calls = 0;
    const jwt = jwtAuthenticator({
      issuer: ISSUER, audience: AUDIENCE, jwksUri: ISSUER + '/jwks',
      fetch: async () => ++calls === 1 ? Response.json({ keys }) : new Response(null, { status: 503 }),
    });
    const gateway = createAgentGateway({
      site: { name: 'Store', url: AUDIENCE },
      auth: { required: true, authenticators: [jwt] },
      rateLimit: { max: 3 },
    });
    const list = async (token: string) => {
      const response = await gateway.handle(new Request(AUDIENCE + '/mcp', {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }), { remoteAddress: '192.0.2.1' });
      return response.status;
    };
    assert.equal(await list(valid), 200);
    assert.deepEqual(await Promise.all([list(other), list(other), list(valid)]), [401, 401, 200]);
    assert.equal(await list(valid), 200);
    assert.equal(await list(other), 401);
    // Three unresolved credentials have exhausted this address for the window.
    assert.equal(await list(other), 429);
    assert.equal(calls, 2);
  });

  it('never falls back to a JWKS that expires during the shared refresh', async (t) => {
    let now = NOW * 1000;
    t.mock.method(Date, 'now', () => now);
    const pair = await ecPair();
    const keys = [{ ...await subtle.exportKey('jwk', pair.publicKey), kid: 'active' }];
    const valid = await signEs256(pair, { alg: 'ES256', kid: 'active' }, baseClaims());
    const other = await signEs256(pair, { alg: 'ES256', kid: 'next' }, baseClaims());
    let calls = 0;
    const reader = jwtAuthenticator({
      issuer: ISSUER, audience: AUDIENCE, jwksUri: ISSUER + '/jwks', jwksCacheMs: 1000,
      fetch: async () => {
        if (++calls === 1) return Response.json({ keys });
        if (calls === 2) now += 100;
        return new Response(null, { status: 503 });
      },
    });
    assert.ok(await reader.authenticate(withBearer(valid)));
    now += 900;
    const rejected = (token: string) => assert.rejects(
      async () => reader.authenticate(withBearer(token)), /JWKS fetch failed: 503/,
    );
    await Promise.all([rejected(other), rejected(valid)]);
    assert.equal(calls, 2);
    await rejected(valid);
    assert.equal(calls, 2, 'expired keys are never reused during failure backoff');
    now += 5001;
    await rejected(valid);
    assert.equal(calls, 3);
  });

  it('does not forward credentials to an external verifier for public guides', async () => {
    let calls = 0;
    const gateway = createAgentGateway({
      site: { name: 'Store', url: AUDIENCE },
      auth: { verify: () => { calls++; return undefined; } },
      rateLimit: { max: 3 },
    });
    const response = await gateway.handle(new Request(AUDIENCE + '/llms.txt', {
      headers: { authorization: 'Bearer fixture-for-public-guide' },
    }));
    assert.equal(response.status, 200);
    assert.equal(calls, 0);
  });

  it('uses verified JWT identities for shared quotas across renewals and gateways', async () => {
    const pair = await ecPair();
    const keys = [{ ...await subtle.exportKey('jwk', pair.publicKey), kid: 'store' }];
    const auth = jwtAuthenticator({ issuer: ISSUER, audience: AUDIENCE, jwks: { keys } });
    const store = new MemoryStore();
    let calls = 0;
    const make = () => createAgentGateway({
      site: { name: 'Store', url: AUDIENCE },
      auth: { required: true, authenticators: [{ authenticate: req => { calls++; return auth.authenticate(req); } }] },
      rateLimit: { store, max: 1, windowMs: 86_400_000 },
    });
    const a = make(), b = make();
    const list = async (gw: typeof a, sub: string, jti: string) => {
      const token = await signEs256(pair, { alg: 'ES256', kid: 'store' }, baseClaims({ sub, jti }));
      const response = await gw.handle(new Request(AUDIENCE + '/mcp', {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }), { remoteAddress: '192.0.2.1' });
      return response.status;
    };
    assert.equal(await list(a, 'customer-a', '1'), 200);
    assert.equal(await list(b, 'customer-b', '2'), 200);
    assert.equal(await list(b, 'customer-a', '3'), 429);
    assert.equal(calls, 3, 'each request verifies once');
    const buckets = await store.list('rate:principal:');
    assert.equal(buckets.length, 2);
    for (const key of buckets) assert.match(key, /^rate:principal:[a-f0-9]{64}:\d+$/);
  });

  it('ignores requests without a bearer token', async () => {
    const authenticator = jwtAuthenticator({ issuer: ISSUER, jwks: { keys: [] }, audience: AUDIENCE });
    assert.equal(await authenticator.authenticate(new Request('http://localhost/')), undefined);
  });
});

// ── RFC 7662 introspection ──────────────────────────────────────────

describe('introspection authenticator', () => {
  function fakeFetch(response: object, seen: { url?: string; init?: RequestInit } = {}): typeof fetch {
    return (async (url: any, init: any) => {
      seen.url = String(url);
      seen.init = init;
      return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  }

  it('accepts an active token for this audience', async () => {
    const authenticator = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect',
      clientId: 'gateway',
      clientSecret: 's3cret',
      audience: AUDIENCE,
      fetch: fakeFetch({ active: true, sub: 'u1', aud: AUDIENCE, scope: 'read write', username: 'ben' }),
    });
    const principal = await authenticator.authenticate(withBearer('opaque-token'));
    assert.ok(principal);
    const scope = createHash('sha256').update('https://id.example/introspect').digest('base64url');
    assert.equal(principal.id, 'introspect-user:' + scope + ':u1');
    const app = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect', clientId: 'gateway', clientSecret: 'fixture',
      audience: AUDIENCE, fetch: fakeFetch({ active: true, client_id: 'u1', aud: AUDIENCE }),
    });
    assert.equal((await app.authenticate(withBearer('opaque-token')))?.id, 'introspect-client:' + scope + ':u1');
    assert.equal(principal.name, 'ben');
    assert.deepEqual(principal.scopes, ['read', 'write']);
  });

  it('sends the token to the endpoint with client credentials', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const authenticator = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect',
      clientId: 'gateway',
      clientSecret: 's3cret',
      audience: AUDIENCE,
      fetch: fakeFetch({ active: true, sub: 'u1', aud: AUDIENCE }, seen),
    });
    await authenticator.authenticate(withBearer('opaque-token'));
    assert.equal(seen.url, 'https://id.example/introspect');
    assert.equal(seen.init?.method, 'POST');
    const headers = seen.init?.headers as Record<string, string>;
    assert.equal(headers.authorization, `Basic ${Buffer.from('gateway:s3cret').toString('base64')}`);
    assert.match(String(seen.init?.body), /token=opaque-token/);
  });

  it('rejects inactive tokens', async () => {
    const authenticator = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect',
      clientId: 'gateway',
      clientSecret: 's3cret',
      audience: AUDIENCE,
      fetch: fakeFetch({ active: false }),
    });
    assert.equal(await authenticator.authenticate(withBearer('revoked')), undefined);
  });

  it('rejects active tokens minted for a different audience', async () => {
    const authenticator = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect',
      clientId: 'gateway',
      clientSecret: 's3cret',
      audience: AUDIENCE,
      fetch: fakeFetch({ active: true, sub: 'u1', aud: 'https://other.example' }),
    });
    assert.equal(await authenticator.authenticate(withBearer('elsewhere')), undefined);
  });

  it('fails closed when the introspection endpoint errors', async () => {
    const authenticator = introspectionAuthenticator({
      endpoint: 'https://id.example/introspect',
      clientId: 'gateway',
      clientSecret: 's3cret',
      audience: AUDIENCE,
      fetch: (async () => new Response('boom', { status: 500 })) as typeof fetch,
    });
    await assert.rejects(async () => authenticator.authenticate(withBearer('opaque-token')), /unavailable/);
  });

  it('separates users of one client and providers that share the same username', async () => {
    const lookup = async (username: string, namespace: string) => {
      const seen: { init?: RequestInit } = {};
      const auth = introspectionAuthenticator({
        endpoint:'https://id.example/introspect', namespace, clientId:'app:name', clientSecret:'a b+c%',
        audience: AUDIENCE, fetch: fakeFetch({active:true, username, client_id:'app', aud:AUDIENCE},seen),
      });
      const principal = await auth.authenticate(withBearer('token'));
      assert.equal(new Headers(seen.init?.headers).get('authorization'), 'Basic ' + Buffer.from('app%3Aname:a+b%2Bc%25').toString('base64'));
      assert.match(principal!.id,/^introspect-username:/);
      return principal!.id;
    };
    const alice = await lookup('alice','one');
    assert.notEqual(alice, await lookup('sam','one'));
    assert.notEqual(alice, await lookup('alice','two'));
  });
});

it('unavailable identity services do not challenge a working user to sign in again', async () => {
  const gateway = createAgentGateway({
    site: {name:'Kitchen',url:'https://kitchen.example'},
    auth: {required:true,verify(){throw new Error('private provider diagnostic');}},
  });
  const response = await gateway.handle(new Request('https://kitchen.example/mcp',{method:'POST',
    headers:{authorization:'Bearer opaque','content-type':'application/json'},body:'{}'}));
  assert.equal(response.status,503);
  assert.ok(response.headers.has('retry-after'));
  assert.equal(response.headers.has('www-authenticate'),false);
  assert.doesNotMatch(await response.text(),/diagnostic/);
});
