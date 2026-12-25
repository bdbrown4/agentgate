// AP2 test fixtures: disposable keys and signed SD-JWT mandates.
// Everything here is synthetic - no real cards, accounts or networks.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { base64url, sha256b64, signJws, privateKey, publicJwk, type Jwk } from '../../src/payments/jose.ts';

export function ecKey(kid?: string): Jwk {
  const { privateKey: key } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = key.export({ format: 'jwk' }) as unknown as Jwk;
  return { ...jwk, kid, alg: 'ES256' } as Jwk;
}

export function edKey(kid?: string): Jwk {
  const { privateKey: key } = generateKeyPairSync('ed25519');
  const jwk = key.export({ format: 'jwk' }) as unknown as Jwk;
  return { ...jwk, kid, alg: 'EdDSA' } as Jwk;
}

export const publicOf = (jwk: Jwk): Jwk => publicJwk(jwk);

export function signJwt(payload: Record<string, unknown>, key: Jwk, options: { kid?: string; typ?: string } = {}): string {
  const alg = key.kty === 'EC' ? 'ES256' : key.kty === 'OKP' ? 'EdDSA' : 'RS256';
  return signJws(payload, privateKey(key), { alg, typ: options.typ ?? 'JWT', kid: options.kid ?? key.kid });
}

export interface SdJwtBuild {
  compact: string;
  disclosures: string[];
  issuer: string;
}

/**
 * Build an SD-JWT: every [name, value] pair becomes one disclosure.
 * Claims in `clear` stay directly in the payload.
 */
export function buildSdJwt(
  clear: Record<string, unknown>,
  selective: [string, unknown][],
  issuerKey: Jwk,
  options: { kid?: string; typ?: string } = {},
): SdJwtBuild {
  const disclosures: string[] = [];
  const sd: string[] = [];
  for (const [name, value] of selective) {
    const disclosure = base64url(JSON.stringify([randomBytes(16).toString('base64url'), name, value]));
    disclosures.push(disclosure);
    sd.push(sha256b64(disclosure));
  }
  const payload: Record<string, unknown> = { ...clear };
  if (sd.length) payload._sd = sd;
  payload._sd_alg = 'sha-256';
  const issuer = signJwt(payload, issuerKey, { kid: options.kid ?? issuerKey.kid, typ: options.typ ?? 'kb+sd-jwt' });
  return { compact: [issuer, ...disclosures].join('~') + '~', disclosures, issuer };
}

/** Attach a key-binding JWT signed by the holder key. */
export function withKeyBinding(mandate: SdJwtBuild, holderKey: Jwk, options: { aud: string; nonce?: string; iat?: number }): string {
  const presentation = [mandate.issuer, ...mandate.disclosures].join('~') + '~';
  const sdHash = sha256b64(presentation);
  const iat = options.iat ?? Math.floor(Date.now() / 1000);
  const kb = signJwt({ aud: options.aud, iat, exp: iat + 300, nonce: options.nonce ?? 'n-1', sd_hash: sdHash }, holderKey, { typ: 'kb+jwt' });
  return presentation + kb;
}
