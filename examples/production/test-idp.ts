/**
 * A local OIDC identity provider for the production reference's tests and
 * demo. It is NOT part of the product: the verifier (`idp.ts`) speaks
 * standard OIDC discovery/JWKS, so a real deployment points it at an
 * existing provider. This stand-in issues RS256 tokens signed with a
 * throwaway key generated at startup.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';

export interface TestIdp {
  issuer: string;
  audience: string;
  jwksUrl: string;
  issue(
    claims: Record<string, unknown> & { sub: string },
    options?: { expiresInSeconds?: number; audience?: string },
  ): string;
  close(): Promise<void>;
}

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function startTestIdp(port = 0, host = '127.0.0.1'): Promise<TestIdp> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const server = createServer((request, response) => {
    if (request.url === '/.well-known/jwks.json') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [{ ...jwk, kid: 'test-key', use: 'sig', alg: 'RS256' }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const issuer = `http://${host}:${actualPort}`;
  const audience = 'agentgate-console';
  return {
    issuer,
    audience,
    jwksUrl: `${issuer}/.well-known/jwks.json`,
    issue(claims, options = {}) {
      const now = Math.floor(Date.now() / 1000);
      const header = { alg: 'RS256', kid: 'test-key', typ: 'JWT' };
      const payload = {
        iss: issuer,
        aud: options.audience ?? audience,
        iat: now,
        exp: now + (options.expiresInSeconds ?? 300),
        ...claims,
      };
      const signingInput = `${b64(header)}.${b64(payload)}`;
      const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url');
      return `${signingInput}.${signature}`;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
