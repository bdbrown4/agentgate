/**
 * Dependency-free OIDC ID-token verifier for the production reference.
 * Works with any standard identity provider (Auth0, Entra ID, Okta,
 * Keycloak...) via its issuer, audience and JWKS URL. RS256 and ES256.
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';

export interface OidcOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
  /** Clock skew tolerated on exp/nbf/iat, in seconds. Default 30. */
  clockSkewSeconds?: number;
  /** How long fetched signing keys are reused, in ms. Default 10 minutes. */
  cacheMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface OidcClaims {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  email?: string;
  name?: string;
  tenant?: string;
  [claim: string]: unknown;
}

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcError';
  }
}

interface Jwk {
  kid?: string;
  kty: string;
  [field: string]: unknown;
}

interface CachedKeys {
  keys: Jwk[];
  fetchedAt: number;
}

function decodeBase64Url(segment: string): Buffer {
  return Buffer.from(segment.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
}

function decodeJson(segment: string, part: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBase64Url(segment).toString('utf8'));
  } catch {
    throw new OidcError(`token ${part} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OidcError(`token ${part} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

const ALGORITHMS: Record<string, { digest: string; p1363?: boolean }> = {
  RS256: { digest: 'sha256' },
  RS384: { digest: 'sha384' },
  RS512: { digest: 'sha512' },
  ES256: { digest: 'sha256', p1363: true },
};

export function createOidcVerifier(options: OidcOptions): (token: string) => Promise<OidcClaims> {
  const clockSkewMs = (options.clockSkewSeconds ?? 30) * 1000;
  const cacheMs = options.cacheMs ?? 10 * 60 * 1000;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let cached: CachedKeys | undefined;

  async function signingKeys(): Promise<Jwk[]> {
    if (cached && now() - cached.fetchedAt < cacheMs) return cached.keys;
    const response = await fetchImpl(options.jwksUrl);
    if (!response.ok) throw new OidcError(`JWKS fetch failed with HTTP ${response.status}`);
    const body = (await response.json()) as { keys?: Jwk[] };
    if (!Array.isArray(body.keys)) throw new OidcError('JWKS response has no keys array');
    cached = { keys: body.keys, fetchedAt: now() };
    return body.keys;
  }

  return async function verifyToken(token: string): Promise<OidcClaims> {
    if (typeof token !== 'string') throw new OidcError('token must be a string');
    const parts = token.split('.');
    if (parts.length !== 3) throw new OidcError('token is not a compact JWS');
    const header = decodeJson(parts[0]!, 'header');
    const payload = decodeJson(parts[1]!, 'payload');
    const algorithm = ALGORITHMS[String(header.alg ?? '')];
    if (!algorithm || typeof header.alg !== 'string') {
      throw new OidcError(`unsupported token algorithm: ${String(header.alg)}`);
    }
    const keys = await signingKeys();
    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    const jwk = keys.find((key) => (kid ? key.kid === kid : true) && key.kty)
      ?? (kid ? undefined : keys[0]);
    if (!jwk) throw new OidcError(`no signing key for kid ${kid ?? '(none)'}`);
    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({ key: jwk as unknown as JsonWebKeyLike, format: 'jwk' });
    } catch (error) {
      throw new OidcError(`signing key is unusable: ${(error as Error).message}`);
    }
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const signature = decodeBase64Url(parts[2]!);
    let valid: boolean;
    try {
      valid = cryptoVerify(
        algorithm.digest,
        signed,
        algorithm.p1363 ? { key: publicKey, dsaEncoding: 'ieee-p1363' } : publicKey,
        signature,
      );
    } catch {
      valid = false;
    }
    if (!valid) throw new OidcError('signature does not verify');

    if (payload.iss !== options.issuer) throw new OidcError(`unexpected issuer: ${String(payload.iss)}`);
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(options.audience)) {
      throw new OidcError(`token is not for audience ${options.audience}`);
    }
    const exp = typeof payload.exp === 'number' ? payload.exp * 1000 : Number.NaN;
    if (!Number.isFinite(exp)) throw new OidcError('token has no exp');
    if (now() > exp + clockSkewMs) throw new OidcError('token is expired');
    if (typeof payload.nbf === 'number' && now() < payload.nbf * 1000 - clockSkewMs) {
      throw new OidcError('token is not yet valid');
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new OidcError('token has no sub');
    }
    return payload as OidcClaims;
  };
}

/** Structural type for createPublicKey's JWK input (TS lib omits it). */
interface JsonWebKeyLike {
  kty: string;
  [field: string]: unknown;
}
