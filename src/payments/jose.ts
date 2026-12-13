// ── JOSE + SD-JWT primitives on node:crypto ─────────────────────────
//
// Zero dependencies: JWS compact verification/signing for ES256, EdDSA
// and RS256 via node:crypto (a maintained implementation), plus the
// SD-JWT processing AP2 mandates need (issuer JWT + disclosures +
// optional key binding JWT).
//
// This module verifies signature, algorithm allow-lists and digests. It
// never decides whether a mandate is *authorized* - that is ap2.ts.

import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign, verify as cryptoVerify, type JsonWebKey as NodeJsonWebKey, type KeyObject } from 'node:crypto';

export const ALGORITHMS = ['ES256', 'EdDSA', 'RS256'] as const;
export type Algorithm = (typeof ALGORITHMS)[number];

export class JoseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'JoseError';
    this.code = code;
  }
}

export function base64url(input: Uint8Array | string): string {
  return Buffer.from(input).toString('base64url');
}

export function fromBase64url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new JoseError('invalid_encoding', 'Not base64url');
  return Buffer.from(value, 'base64url');
}

export function sha256(input: Uint8Array | string): Buffer {
  return createHash('sha256').update(input).digest();
}

export function sha256b64(input: Uint8Array | string): string {
  return sha256(input).toString('base64url');
}

export function hmac(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

// ── JCS (RFC 8785) ─────────────────────────────────────────────────
// Object members sort by UTF-16 code units; arrays keep order; strings
// and numbers use ECMAScript JSON.stringify (which is RFC 8785's basis).
export function jcs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((entry) => jcs(entry)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + jcs(record[key])).join(',') + '}';
}

// ── Keys ──────────────────────────────────────────────────────────

export interface Jwk {
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
  n?: string;
  e?: string;
  kid?: string;
  use?: string;
  alg?: string;
}

export function publicJwk(jwk: Jwk): Jwk {
  const { d: _private, ...rest } = jwk;
  return rest;
}

/** RFC 7638 JWK thumbprint (sha-256, base64url). */
export function thumbprint(jwk: Jwk): string {
  const members = jwk.kty === 'EC'
    ? { crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y }
    : jwk.kty === 'OKP'
      ? { crv: jwk.crv, kty: 'OKP', x: jwk.x }
      : { e: jwk.e, kty: 'RSA', n: jwk.n };
  return sha256b64(jcs(members));
}

export function publicKey(jwk: Jwk): KeyObject {
  try {
    return createPublicKey({ key: jwk as unknown as NodeJsonWebKey, format: 'jwk' });
  } catch (error) {
    throw new JoseError('invalid_key', `Not a usable public JWK: ${(error as Error).message}`);
  }
}

export function privateKey(jwk: Jwk): KeyObject {
  try {
    return createPrivateKey({ key: jwk as unknown as NodeJsonWebKey, format: 'jwk' });
  } catch (error) {
    throw new JoseError('invalid_key', `Not a usable private JWK: ${(error as Error).message}`);
  }
}

// ── JWS ──────────────────────────────────────────────────────────

export interface JwsHeader {
  alg: string;
  typ?: string;
  kid?: string;
  [key: string]: unknown;
}

export interface Jws {
  header: JwsHeader;
  payload: Record<string, unknown>;
  rawHeader: string;
  rawPayload: string;
  signature: string;
  compact: string;
}

const nodeAlgorithm = (alg: string): { name: string | null } => {
  switch (alg) {
    case 'ES256': return { name: 'sha256' };
    // Ed25519 takes no digest algorithm in node:crypto.
    case 'EdDSA': return { name: null };
    case 'RS256': return { name: 'sha256' };
    default: throw new JoseError('unsupported_algorithm', `Unsupported JWS algorithm '${alg}'`);
  }
};

export function parseJws(compact: string): Jws {
  const parts = compact.split('.');
  if (parts.length !== 3) throw new JoseError('malformed', 'A JWS compact serialization has three parts');
  const [rawHeader, rawPayload, signature] = parts;
  let header: JwsHeader;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(fromBase64url(rawHeader).toString('utf8'));
    payload = JSON.parse(fromBase64url(rawPayload).toString('utf8'));
  } catch {
    throw new JoseError('malformed', 'The JWS header or payload is not base64url JSON');
  }
  if (typeof header?.alg !== 'string') throw new JoseError('malformed', 'The JWS header has no alg');
  if (payload === null || typeof payload !== 'object') throw new JoseError('malformed', 'The JWS payload is not a JSON object');
  return { header, payload, rawHeader, rawPayload, signature, compact };
}

export function verifyJws(jws: Jws, key: KeyObject, options: { algorithms?: readonly string[] } = {}): void {
  const allowed = options.algorithms ?? ALGORITHMS;
  if (!allowed.includes(jws.header.alg)) throw new JoseError('unsupported_algorithm', `Algorithm '${jws.header.alg}' is not allowed here`);
  const { name } = nodeAlgorithm(jws.header.alg);
  const data = Buffer.from(`${jws.rawHeader}.${jws.rawPayload}`);
  const signature = fromBase64url(jws.signature);
  let ok = false;
  try {
    ok = cryptoVerify(name, data, { key, dsaEncoding: jws.header.alg === 'ES256' ? 'ieee-p1363' : undefined }, signature);
  } catch (error) {
    throw new JoseError('invalid_signature', `Signature check failed: ${(error as Error).message}`);
  }
  if (!ok) throw new JoseError('invalid_signature', 'The JWS signature does not verify');
}

export function signJws(payload: Record<string, unknown>, key: KeyObject, header: JwsHeader): string {
  const rawHeader = base64url(JSON.stringify(header));
  const rawPayload = base64url(JSON.stringify(payload));
  const { name } = nodeAlgorithm(header.alg);
  const signature = cryptoSign(name, Buffer.from(`${rawHeader}.${rawPayload}`), {
    key,
    dsaEncoding: header.alg === 'ES256' ? 'ieee-p1363' : undefined,
  });
  return `${rawHeader}.${rawPayload}.${signature.toString('base64url')}`;
}

// ── Time claims ─────────────────────────────────────────────────

export function checkTimeClaims(payload: Record<string, unknown>, options: { now?: number; clockSkewSeconds?: number; requireExp?: boolean } = {}): void {
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const skew = options.clockSkewSeconds ?? 60;
  if (typeof payload.exp === 'number' && now > payload.exp + skew) throw new JoseError('expired', 'The token has expired');
  if (options.requireExp && typeof payload.exp !== 'number') throw new JoseError('missing_claim', 'The token must expire (exp)');
  if (typeof payload.nbf === 'number' && now + skew < payload.nbf) throw new JoseError('not_yet_valid', 'The token is not valid yet');
  if (typeof payload.iat === 'number' && payload.iat > now + skew) throw new JoseError('not_yet_valid', 'The token was issued in the future');
}

// ── SD-JWT ──────────────────────────────────────────────────────

export interface SdJwt {
  /** The issuer-signed JWT. */
  issuer: Jws;
  /** Base64url disclosures, in the order presented. */
  disclosures: string[];
  /** The optional key binding JWT. */
  keyBinding?: Jws;
}

export interface SdJwtResult {
  /** The issuer payload with every matching disclosure merged in. */
  claims: Record<string, unknown>;
  /** Claims that were disclosed (name or array index -> value). */
  disclosed: Map<string, unknown>;
  /** Digests that appeared in the payload but were never disclosed. */
  undisclosed: string[];
}

export function parseSdJwt(compact: string): SdJwt {
  const parts = compact.split('~');
  const issuer = parts[0];
  const trailing = parts.slice(1);
  const last = trailing[trailing.length - 1];
  const hasKeyBinding = trailing.length > 0 && last !== '' && last.split('.').length === 3;
  const disclosures = trailing.filter((entry, index) => entry !== '' && !(hasKeyBinding && index === trailing.length - 1));
  const result: SdJwt = { issuer: parseJws(issuer), disclosures };
  if (hasKeyBinding) result.keyBinding = parseJws(last);
  return result;
}

/** Expand an SD-JWT: verify the digest of each disclosure against the presented payload. */
export function expandSdJwt(sd: SdJwt, options: { hashAlg?: string } = {}): SdJwtResult {
  if (options.hashAlg && options.hashAlg !== 'sha-256') throw new JoseError('unsupported_hash', `Unsupported _sd_alg '${options.hashAlg}'`);
  const claims: Record<string, unknown> = JSON.parse(JSON.stringify(sd.issuer.payload));
  const disclosed = new Map<string, unknown>();
  const known = new Set<string>();
  for (const entry of sd.disclosures) {
    let decoded: unknown[];
    try {
      decoded = JSON.parse(fromBase64url(entry).toString('utf8'));
    } catch {
      throw new JoseError('malformed', 'A disclosure is not base64url JSON');
    }
    if (!Array.isArray(decoded) || (decoded.length !== 2 && decoded.length !== 3)) {
      throw new JoseError('malformed', 'A disclosure must be [salt, name, value] or [salt, value]');
    }
    const digest = sha256b64(entry);
    known.add(digest);
    const name = decoded.length === 3 ? decoded[1] as string : undefined;
    const value = decoded[decoded.length - 1];
    mergeDigest(claims, digest, name, value, disclosed);
  }
  const undisclosed: string[] = [];
  collectUndisclosed(claims, known, undisclosed);
  return { claims, disclosed, undisclosed };
}

function mergeDigest(
  node: unknown,
  digest: string,
  name: string | undefined,
  value: unknown,
  disclosed: Map<string, unknown>,
): boolean {
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index++) {
      if (node[index] === digest && name === undefined) {
        node[index] = value;
        disclosed.set(String(index), value);
        return true;
      }
      if (mergeDigest(node[index], digest, name, value, disclosed)) return true;
    }
    return false;
  }
  if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const list = record._sd;
    if (Array.isArray(list)) {
      const position = list.indexOf(digest);
      if (position >= 0 && name !== undefined) {
        list.splice(position, 1);
        if (list.length === 0) delete record._sd;
        record[name] = value;
        disclosed.set(name, value);
        return true;
      }
    }
    for (const key of Object.keys(record)) {
      if (mergeDigest(record[key], digest, name, value, disclosed)) return true;
    }
  }
  return false;
}

function collectUndisclosed(node: unknown, known: Set<string>, out: string[]): void {
  if (Array.isArray(node)) {
    for (const entry of node) collectUndisclosed(entry, known, out);
    return;
  }
  if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (Array.isArray(record._sd)) {
      for (const digest of record._sd as string[]) {
        if (!known.has(digest)) out.push(digest);
      }
    }
    for (const key of Object.keys(record)) collectUndisclosed(record[key], known, out);
  }
}

/**
 * The SD-JWT presentation hash (`sd_hash`): sha-256 over the issuer JWT,
 * the disclosures and the trailing '~', base64url.
 */
export function sdHash(sd: SdJwt, options: { withKeyBinding?: boolean } = {}): string {
  const parts = [sd.issuer.compact, ...sd.disclosures];
  let joined = parts.join('~') + '~';
  if (options.withKeyBinding && sd.keyBinding) joined += sd.keyBinding.compact;
  return sha256b64(joined);
}

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}
