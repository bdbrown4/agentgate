import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import type { Authenticator } from '../src/types.ts';
import { authenticate } from '../src/middleware.ts';
import { jwtAuthenticator } from '../src/auth/jwt.ts';
import { introspectionAuthenticator } from '../src/auth/introspection.ts';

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
    assert.equal(principal.id, 'introspect:u1');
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
    assert.equal(await authenticator.authenticate(withBearer('opaque-token')), undefined);
  });
});
