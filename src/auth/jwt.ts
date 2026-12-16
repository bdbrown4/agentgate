import { webcrypto } from 'node:crypto';
import type { Authenticator, Principal } from '../types.ts';
import { audienceMatches, bearerToken, principalFromClaims } from './shared.ts';

const { subtle } = webcrypto;

export interface JwtAuthenticatorOptions {
  /** Expected issuer (`iss`). Exact match, required. */
  issuer: string;
  /** JWKS endpoint. Either this or `jwks` is required. */
  jwksUri?: string;
  /** Inline JWKS (already fetched), instead of `jwksUri`. */
  jwks?: { keys: JsonWebKey[] };
  /**
   * Accepted audiences (`aud` must contain one). Required unless
   * `allowAnyAudience` is set: an unchecked token from one service must not
   * open another (RFC 8707).
   */
  audience?: string | string[];
  /** Accept tokens regardless of `aud`. Only for tokens with a single consumer. */
  allowAnyAudience?: boolean;
  /** Signing algorithms accepted. Default: RS256, RS384, RS512, PS256, PS384, PS512, ES256, ES384, ES512, EdDSA. */
  algorithms?: string[];
  /** Claim holding scopes. Default: scope, then scp, roles, permissions. */
  scopesClaim?: string;
  /** Claim holding the display name. Default: name, then username/sub. */
  nameClaim?: string;
  /** Clock skew tolerated on exp/nbf, in seconds. Default 0. */
  clockToleranceSeconds?: number;
  /** How long a fetched JWKS is reused. Default 10 minutes. */
  jwksCacheMs?: number;
  /** Minimum time between early refreshes for unknown key IDs. Default 30 seconds. */
  jwksRefreshCooldownMs?: number;
  /** Fetch implementation for the JWKS (tests, or your own caching/proxy). */
  fetch?: typeof fetch;
}

interface AlgorithmSpec {
  importParams: RsaHashedImportParams | EcKeyImportParams | Algorithm;
  verifyParams: Algorithm | EcdsaParams | RsaPssParams;
}

const ALGORITHMS: Record<string, AlgorithmSpec> = {
  RS256: { importParams: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyParams: { name: 'RSASSA-PKCS1-v1_5' } },
  RS384: { importParams: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' }, verifyParams: { name: 'RSASSA-PKCS1-v1_5' } },
  RS512: { importParams: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, verifyParams: { name: 'RSASSA-PKCS1-v1_5' } },
  PS256: { importParams: { name: 'RSA-PSS', hash: 'SHA-256' }, verifyParams: { name: 'RSA-PSS', saltLength: 32 } },
  PS384: { importParams: { name: 'RSA-PSS', hash: 'SHA-384' }, verifyParams: { name: 'RSA-PSS', saltLength: 48 } },
  PS512: { importParams: { name: 'RSA-PSS', hash: 'SHA-512' }, verifyParams: { name: 'RSA-PSS', saltLength: 64 } },
  ES256: { importParams: { name: 'ECDSA', namedCurve: 'P-256' }, verifyParams: { name: 'ECDSA', hash: 'SHA-256' } },
  ES384: { importParams: { name: 'ECDSA', namedCurve: 'P-384' }, verifyParams: { name: 'ECDSA', hash: 'SHA-384' } },
  ES512: { importParams: { name: 'ECDSA', namedCurve: 'P-521' }, verifyParams: { name: 'ECDSA', hash: 'SHA-512' } },
  EdDSA: { importParams: { name: 'Ed25519' }, verifyParams: { name: 'Ed25519' } },
};

function decodeJson(part: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verify JWTs against a JWKS (Auth0, Entra, Okta, anything standards-based).
 * Checks the signature, then iss, aud, exp and nbf before trusting any claim.
 */
export function jwtAuthenticator(options: JwtAuthenticatorOptions): Authenticator {
  if (!options.jwksUri && !options.jwks) throw new Error('jwtAuthenticator: pass jwksUri or jwks');
  if (!options.audience && !options.allowAnyAudience)
    throw new Error('jwtAuthenticator: pass audience (this server\'s resource URL) or allowAnyAudience');
  const allowed = new Set(options.algorithms ?? Object.keys(ALGORITHMS));
  const fetchImpl = options.fetch ?? fetch;
  const cacheMs = options.jwksCacheMs ?? 10 * 60_000;
  const skew = options.clockToleranceSeconds ?? 0;
  const cooldown = options.jwksRefreshCooldownMs ?? 30_000;
  if (!Number.isFinite(cooldown) || cooldown < 0) throw new TypeError('jwksRefreshCooldownMs must be a nonnegative number');
  let nextRefresh = 0;
  let cached: { keys: JsonWebKey[]; at: number } | undefined;
  let pending: Promise<JsonWebKey[]> | undefined;

  async function fetchKeys(): Promise<JsonWebKey[]> {
    const response = await fetchImpl(options.jwksUri!);
    if (!response.ok) throw new Error(`JWKS fetch failed: ${response.status}`);
    const body = (await response.json()) as { keys?: JsonWebKey[] };
    if (!Array.isArray(body?.keys) || !body.keys.every(key => key && typeof key.kty === 'string')) {
      throw new Error('Invalid JWKS response');
    }
    cached = { keys: body.keys, at: Date.now() };
    return cached.keys;
  }

  async function jwks(kid?: string): Promise<JsonWebKey[]> {
    if (options.jwks) return options.jwks.keys;
    const now = Date.now();
    const fresh = cached && now - cached.at < cacheMs ? cached : undefined;
    if (fresh) {
      if (!kid || fresh.keys.some(key => (key as { kid?: string }).kid === kid)) return fresh.keys;
      // One early refresh per issuer cache, shared across all callers and IDs.
      // A cold or expired cache already does a full fetch below.
      if (pending) return pending;
      if (now < nextRefresh) return fresh.keys;
      nextRefresh = now + cooldown;
    }
    // All waiters share the fallback. An early refresh can outlast the
    // remaining TTL, so check again at failure without extending the cache.
    pending ??= fetchKeys().catch(error => {
      if (fresh && Date.now() - fresh.at < cacheMs) return fresh.keys;
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return {
    name: 'jwt',
    async authenticate(req: Request): Promise<Principal | undefined> {
      const token = bearerToken(req);
      if (!token) return undefined;
      const parts = token.split('.');
      if (parts.length !== 3) return undefined;
      const [rawHeader, rawPayload, rawSignature] = parts;
      const header = decodeJson(rawHeader);
      const claims = decodeJson(rawPayload);
      if (!header || !claims) return undefined;
      const alg = typeof header.alg === 'string' ? header.alg : '';
      const spec = ALGORITHMS[alg];
      if (!spec || !allowed.has(alg)) return undefined;

      // Claim checks first: cheap, and no key material is touched for junk.
      if (claims.iss !== options.issuer) return undefined;
      if (!audienceMatches(claims.aud, options.audience) && !options.allowAnyAudience) return undefined;
      const now = Math.floor(Date.now() / 1000);
      if (typeof claims.exp !== 'number' || claims.exp + skew <= now) return undefined;
      if (typeof claims.nbf === 'number' && claims.nbf - skew > now) return undefined;
      if (typeof claims.sub !== 'string' || !claims.sub) return undefined;

      if (header.kid !== undefined && (typeof header.kid !== 'string' || !header.kid)) return undefined;
      const keys = await jwks(header.kid);
      const candidates = keys.filter((key) => {
        const kid = (key as { kid?: string }).kid;
        if (header.kid && kid !== header.kid) return false;
        const kty = (key as { kty?: string }).kty;
        if (alg.startsWith('RS') || alg.startsWith('PS')) return kty === 'RSA';
        if (alg.startsWith('ES')) return kty === 'EC';
        if (alg === 'EdDSA') return kty === 'OKP';
        return false;
      });
      const signed = Buffer.from(`${rawHeader}.${rawPayload}`);
      const signature = Buffer.from(rawSignature, 'base64url');
      for (const jwk of candidates) {
        try {
          const key = await subtle.importKey('jwk', jwk, spec.importParams, false, ['verify']);
          if (await subtle.verify(spec.verifyParams, key, signature, signed)) {
            return principalFromClaims(claims, {
              source: 'jwt',
              id: `jwt:${claims.iss}#${claims.sub}`,
              scopesClaim: options.scopesClaim,
              nameClaim: options.nameClaim,
            });
          }
        } catch {
          // Incompatible key (wrong curve, unsupported alg in this runtime): try the next.
        }
      }
      return undefined;
    },
  };
}
