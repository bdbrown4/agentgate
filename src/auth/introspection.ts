import type { Authenticator, Principal } from '../types.ts';
import { audienceMatches, bearerToken, principalFromClaims } from './shared.ts';

export interface IntrospectionAuthenticatorOptions {
  /** RFC 7662 introspection endpoint. */
  endpoint: string;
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
 * Any failure (network, non-200, inactive, wrong audience) rejects the token.
 */
export function introspectionAuthenticator(options: IntrospectionAuthenticatorOptions): Authenticator {
  if (!options.audience && !options.allowAnyAudience)
    throw new Error('introspectionAuthenticator: pass audience (this server\'s resource URL) or allowAnyAudience');
  const fetchImpl = options.fetch ?? fetch;
  const basic = Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64');

  return {
    name: 'introspection',
    async authenticate(req: Request): Promise<Principal | undefined> {
      const token = bearerToken(req);
      if (!token) return undefined;
      let body: Record<string, unknown>;
      try {
        const response = await fetchImpl(options.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Basic ${basic}`,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: `token=${encodeURIComponent(token)}&token_type_hint=access_token`,
        });
        if (!response.ok) return undefined;
        body = (await response.json()) as Record<string, unknown>;
      } catch {
        return undefined;
      }
      if (body.active !== true) return undefined;
      if (!options.allowAnyAudience && !audienceMatches(body.aud, options.audience)) return undefined;
      const subject = typeof body.sub === 'string' ? body.sub : typeof body.client_id === 'string' ? body.client_id : undefined;
      if (!subject) return undefined;
      return principalFromClaims(body, {
        source: 'introspect',
        id: typeof body.sub === 'string' ? 'introspect-user:' + subject : 'introspect-client:' + subject,
        scopesClaim: options.scopesClaim,
        nameClaim: options.nameClaim,
      });
    },
  };
}
