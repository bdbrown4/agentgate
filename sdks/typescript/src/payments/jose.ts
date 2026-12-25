// ── JOSE + SD-JWT primitives on node:crypto ─────────────────────────
//
// Zero dependencies: JWS compact verification/signing for ES256, EdDSA
// and RS256 via node:crypto (a maintained implementation), plus the
// SD-JWT processing AP2 mandates need (issuer JWT + disclosures +
// optional key binding JWT).
//
// This module verifies signature, algorithm allow-lists and digests. It
// never decides whether a mandate is *authorized* - that is ap2.ts.

import { parseJsonObject } from '../strict-json.ts';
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
  const copy = { ...jwk };
  for (const name of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) delete (copy as unknown as Record<string, unknown>)[name];
  return copy;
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
  if (typeof compact !== 'string' || compact.length > 1048576) throw new JoseError('malformed', 'Invalid JWS length');
  const parts = compact.split('.');
  if (parts.length !== 3) throw new JoseError('malformed', 'A JWS compact serialization has three parts');
  const [rawHeader, rawPayload, signature] = parts;
  let header: JwsHeader;
  let payload: Record<string, unknown>;
  try {
    if (!parts.every((s) => s && base64url(fromBase64url(s)) === s)) throw new Error('Invalid JWS encoding');
    header = parseJsonObject(fromBase64url(rawHeader)) as JwsHeader;
    payload = parseJsonObject(fromBase64url(rawPayload));
    if (header.crit !== undefined || header.b64 === false ||
        (header.kid !== undefined && (typeof header.kid !== 'string' || !header.kid))) throw new Error('Invalid JWS header');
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
  for (const key of ['exp', 'nbf', 'iat']) {
    if (payload[key] !== undefined && !Number.isFinite(payload[key])) throw new JoseError('invalid_time', 'Invalid token time');
  }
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
  /** Signed paths of hidden elements. A null final component hides an object key. */
  undisclosedPaths: (string | number | null)[][];
}

export function parseSdJwt(compact: string): SdJwt {
  if (typeof compact !== 'string' || compact.length > 1048576) throw new JoseError('malformed', 'Invalid presentation length');
  const parts = compact.split('~');
  if (parts.length < 2 || parts.length > 258 || parts.slice(0, -1).some((v) => !v)) throw new JoseError('malformed', 'Invalid presentation');
  const issuer = parts[0];
  const trailing = parts.slice(1);
  const last = trailing[trailing.length - 1];
  const hasKeyBinding = trailing.length > 0 && last !== '' && last.split('.').length === 3;
  if (!hasKeyBinding && last !== '') throw new JoseError('malformed', 'Missing final SD-JWT delimiter');
  const disclosures = trailing.filter((entry, index) => entry !== '' && !(hasKeyBinding && index === trailing.length - 1));
  const result: SdJwt = { issuer: parseJws(issuer), disclosures };
  if (hasKeyBinding) result.keyBinding = parseJws(last);
  return result;
}

/** Expand an SD-JWT: verify the digest of each disclosure against the presented payload. */
export function expandSdJwt(sd: SdJwt, options: { hashAlg?: string } = {}): SdJwtResult {
  const payload = sd.issuer.payload;
  const invalid = (reason: string): never => { throw new JoseError('malformed', reason); };
  for (const alg of [options.hashAlg, payload._sd_alg]) {
    if (alg !== undefined && alg !== 'sha-256') throw new JoseError('unsupported_hash', 'Unsupported _sd_alg');
  }
  // Resolve by digest, so children may be supplied before the parent.
  // Every disclosure must have exactly one signed slot. RFC 9901 §7.1.
  const parts = new Map<string, unknown[]>();
  for (const encoded of sd.disclosures) {
    const hash = sha256b64(encoded);
    if (parts.has(hash)) invalid('Duplicate disclosure');
    const bytes = fromBase64url(encoded);
    if (base64url(bytes) !== encoded) invalid('Invalid disclosure encoding');
    const wrapper = parseJsonObject(Buffer.concat([Buffer.from('{"d":'), bytes, Buffer.from('}')]));
    if (Object.keys(wrapper).length !== 1) invalid('Invalid disclosure tuple');
    const tuple = wrapper.d;
    if (!Array.isArray(tuple) || ![2, 3].includes(tuple.length) || typeof tuple[0] !== 'string' ||
        (tuple.length === 3 && typeof tuple[1] !== 'string')) return invalid('Malformed disclosure');
    parts.set(hash, tuple);
  }
  const disclosed = new Map<string, unknown>();
  const seen = new Set<string>();
  const undisclosed: string[] = [];
  const undisclosedPaths: (string | number | null)[][] = [];
  const take = (hash: unknown, count: number, path: (string | number | null)[]) => {
    if (typeof hash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(hash) || base64url(fromBase64url(hash)) !== hash || seen.has(hash)) return invalid('Invalid or repeated disclosure digest');
    seen.add(hash);
    const tuple = parts.get(hash);
    if (!tuple) { undisclosed.push(hash); undisclosedPaths.push(path); }
    else if (tuple.length !== count) invalid('Wrong disclosure kind');
    parts.delete(hash);
    return tuple;
  };
  function expand(value: unknown, path: (string | number)[]): unknown {
    const depth = path.length;
    if (depth > 48) return invalid('Excessive disclosure nesting');
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const [index, child] of value.entries()) {
        if (child && typeof child === 'object' && Object.hasOwn(child, '...')) {
          if (Object.keys(child).length !== 1) invalid('Malformed array disclosure');
          const part = take(child['...'], 2, [...path, index]);
          if (part) {
            const entry = expand(part[1], [...path, index]);
            disclosed.set(String(out.length), entry);
            out.push(entry);
          }
        } else out.push(expand(child, [...path, index]));
      }
      return out;
    }
    if (value === null || typeof value !== 'object') return value;
    const raw = value as Record<string, unknown>;
    const result = Object.create(null) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(raw)) {
      if (key === '...' || (key === '_sd_alg' && depth > 0)) invalid('Misplaced disclosure marker');
      if (key !== '_sd' && key !== '_sd_alg') result[key] = expand(entry, [...path, key]);
    }
    if (raw._sd !== undefined) {
      if (!Array.isArray(raw._sd)) return invalid('Invalid disclosure slots');
      for (const hash of raw._sd) {
        const part = take(hash, 3, [...path, null]);
        if (!part) continue;
        const name = part[1] as string;
        if (['_sd', '_sd_alg', '...', '__proto__'].includes(name) || Object.hasOwn(result, name)) invalid('Duplicate or reserved disclosure name');
        result[name] = expand(part[2], [...path, name]);
        disclosed.set(name, result[name]);
      }
    }
    return result;
  }
  const claims = expand(payload, []) as Record<string, unknown>;
  if (parts.size) invalid('Disclosure has no signed slot');
  return { claims, disclosed, undisclosed, undisclosedPaths };
}

export function sdHash(sd: SdJwt, options: { withKeyBinding?: boolean } = {}): string {
  const parts = [sd.issuer.compact, ...sd.disclosures];
  let joined = parts.join('~') + '~';
  if (options.withKeyBinding && sd.keyBinding) joined += sd.keyBinding.compact;
  return sha256b64(joined);
}

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}
