import type { Principal } from '../types.ts';
import { extractApiKey } from '../middleware.ts';

/** Space/comma-delimited string, or an array of strings. */
export function readScopeClaim(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string') return value.split(/[\s,]+/).filter(Boolean);
  return [];
}

/**
 * Scopes from the token's claims. A named claim wins; otherwise the common
 * shapes are tried in order: scope (OAuth), scp (Entra), roles (Entra/Okta),
 * permissions (Auth0).
 */
export function claimScopes(claims: Record<string, unknown>, claim?: string): string[] {
  if (claim) return readScopeClaim(claims[claim]);
  for (const name of ['scope', 'scp', 'roles', 'permissions']) {
    const scopes = readScopeClaim(claims[name]);
    if (scopes.length) return scopes;
  }
  return [];
}

/** Whether the token's `aud` claim names one of the expected audiences. */
export function audienceMatches(aud: unknown, expected: string | string[] | undefined): boolean {
  if (!expected) return true;
  const allowed = Array.isArray(expected) ? expected : [expected];
  const actual = Array.isArray(aud) ? aud.map(String) : typeof aud === 'string' ? [aud] : [];
  return actual.some((value) => allowed.includes(value));
}

/** The bearer token on a request, if any. */
export function bearerToken(req: Request): string | undefined {
  return extractApiKey(req);
}

export function principalFromClaims(
  claims: Record<string, unknown>,
  options: { source: string; id: string; scopesClaim?: string; nameClaim?: string },
): Principal {
  const id = options.id;
  const configuredName = options.nameClaim && claims[options.nameClaim];
  const name =
    (typeof configuredName === 'string' && configuredName) ||
    (typeof claims.name === 'string' && claims.name) ||
    (typeof claims.username === 'string' && claims.username) ||
    (typeof claims.sub === 'string' && claims.sub) ||
    id;
  return { id, name, scopes: claimScopes(claims, options.scopesClaim), anonymous: false };
}
