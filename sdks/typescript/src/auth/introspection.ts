import { createHash } from 'node:crypto';
import { readCapped } from './read-body.ts';
import type { Authenticator, Principal } from '../types.ts';
import { audienceMatches, bearerToken, principalFromClaims } from './shared.ts';

export interface IntrospectionAuthenticatorOptions {
  /** RFC 7662 introspection endpoint. */
  endpoint: string;
  /** Stable authority for persisted principal ids. Defaults to the exact endpoint. */
  namespace?: string;
  /** Bounds for the identity provider's response. */
  timeoutMs?: number;
  maxBytes?: number;
  /** Client credentials for the introspection call (HTTP Basic). */
  clientId: string;
  clientSecret: string;
  /**
   * Accepted audiences (`aud` must contain one when the response carries it;
   * a response without `aud` is rejected). Required unless allowAnyAudience.
   */
  audience?: string | string[];
  /** Accept tokens regardless of `aud`. */
  allowAnyAudience?: boolean;
  /** Claim holding scopes. Default: scope, then scp, roles, permissions. */
  scopesClaim?: string;
  /** Claim holding the display name. Default: username, then sub/client_id. */
  nameClaim?: string;
  /** Fetch implementation (tests, or a custom agent/proxy). */
  fetch?: typeof fetch;
}

/**
 * Validate opaque access tokens with an RFC 7662 introspection endpoint.
 * An inactive token returns no principal. Provider outages throw so the
 * gateway can return 503 without causing an interactive sign-in.
 */
export function introspectionAuthenticator(options: IntrospectionAuthenticatorOptions): Authenticator {
  if (!options.audience && !options.allowAnyAudience)
    throw new Error('introspectionAuthenticator: pass audience (this server\'s resource URL) or allowAnyAudience');
  const fetchImpl = options.fetch ?? fetch;
  const authority = options.namespace ?? options.endpoint;
  const endpoint = new URL(options.endpoint);
  if (!authority.trim() || !options.clientId || !options.clientSecret || endpoint.username || endpoint.password || endpoint.hash ||
      !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))) {
    throw new Error('Supply client credentials, a nonempty namespace and a secure introspection endpoint');
  }
  const scope = createHash('sha256').update(authority).digest('base64url');
  const form = (value: string) => new URLSearchParams({ field: value }).toString().slice(6);
  const basic = Buffer.from(`${form(options.clientId)}:${form(options.clientSecret)}`).toString('base64');
  const timeout = options.timeoutMs ?? 5000, limit = options.maxBytes ?? 1048576;
  if (![timeout, limit].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid introspection bounds');

  return {
    name: 'introspection',
    async authenticate(req: Request): Promise<Principal | undefined> {
      const token = bearerToken(req);
      if (!token) return undefined;
      let body: Record<string, unknown>;
      try {
        const response = await fetchImpl(options.endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
          headers: {
            authorization: `Basic ${basic}`,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: `token=${encodeURIComponent(token)}&token_type_hint=access_token`,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          if (response.status >= 400 && response.status < 500 && response.status !== 429) return undefined;
          throw new Error('Identity provider unavailable');
        }
        const raw = await readCapped(response, limit);
        if (!raw) throw new Error('Invalid identity response');
        body = JSON.parse(raw);
        if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('Invalid identity response');
      } catch {
        throw new Error('Token introspection unavailable');
      }
      if (body.active !== true) return undefined;
      if (!options.allowAnyAudience && !audienceMatches(body.aud, options.audience)) return undefined;
      const kind = body.sub !== undefined ? 'user' : body.username !== undefined ? 'username' : 'client';
      const subject = kind === 'user' ? body.sub : kind === 'username' ? body.username : body.client_id;
      if (typeof subject !== 'string' || !subject.trim()) return undefined;
      return principalFromClaims(body, {
        source: 'introspect',
        id: `introspect-${kind}:${scope}:${subject}`,
        scopesClaim: options.scopesClaim,
        nameClaim: options.nameClaim,
      });
    },
  };
}
