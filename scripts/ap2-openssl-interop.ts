// ── AP2 interoperability: verify our ES256 fixture with the OpenSSL CLI ──
//
//   node --experimental-strip-types scripts/ap2-openssl-interop.ts
//
// Our verifier is JavaScript on node:crypto; OpenSSL is an independent
// implementation of the same standard. This signs a mandate-shaped JWT with
// the test fixture, converts the JOSE raw r||s signature to the DER form
// OpenSSL expects, and lets `openssl dgst -verify` decide. Prints PASS/FAIL.

import { createPublicKey } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ecKey, signJwt } from '../sdks/typescript/test/fixtures/ap2.ts';

const key = ecKey('interop');
const jwt = signJwt({ iss: 'https://fixture.example', sub: 'interop', iat: 1_780_000_000 }, key);
const [header, payload, signature] = jwt.split('.');

const der = (raw: Buffer): Buffer => {
  const integer = (part: Buffer): Buffer => {
    let i = 0;
    while (i < part.length - 1 && part[i] === 0) i++;
    let body = part.subarray(i);
    if (body[0] & 0x80) body = Buffer.concat([Buffer.from([0]), body]);
    return Buffer.concat([Buffer.from([0x02, body.length]), body]);
  };
  const body = Buffer.concat([integer(raw.subarray(0, 32)), integer(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
};

const dir = tmpdir();
const inputPath = join(dir, 'ap2-interop-input.txt');
const sigPath = join(dir, 'ap2-interop-sig.der');
const pubPath = join(dir, 'ap2-interop-pub.pem');
writeFileSync(inputPath, `${header}.${payload}`);
writeFileSync(sigPath, der(Buffer.from(signature, 'base64url')));
writeFileSync(pubPath, createPublicKey({ key: key as never, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string);

let verdict = 'PASS';
try {
  const out = execFileSync('openssl', ['dgst', '-sha256', '-verify', pubPath, '-signature', sigPath, inputPath], { encoding: 'utf8' });
  console.log(`openssl: ${out.trim()} - ${verdict}`);
} catch (error) {
  verdict = 'FAIL';
  console.log(`openssl rejected the signature - ${verdict}\n${(error as Error).message}`);
}

// Negative control: one flipped signature byte must be rejected.
const tampered = Buffer.from(signature, 'base64url');
tampered[10] ^= 0x01;
writeFileSync(sigPath, der(tampered));
let rejected = true;
try {
  execFileSync('openssl', ['dgst', '-sha256', '-verify', pubPath, '-signature', sigPath, inputPath], { encoding: 'utf8' });
  rejected = false;
} catch { rejected = true; }
console.log(`tampered signature rejected: ${rejected}`);
process.exitCode = verdict === 'PASS' && rejected ? 0 : 1;
