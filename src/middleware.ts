import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { json, type AuthOptions, type Principal, type RateLimitOptions } from './types.ts';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The transport header that carries a server-issued MCP session id. */
export const SESSION_HEADER = 'mcp-session-id';

/** Stable anonymous identity for a transport session (the session id is server-issued and unguessable). */
export function anonymousSessionId(sessionId: string): string {
  return `anon:sess:${createHash('sha256').update(sessionId).digest('hex').slice(0, 16)}`;
}

/**
 * Identity for a caller who presented no credential.
 *
 * - With a transport session id there is something verifiable to bind to, so
 *   the same session is the same caller across requests (`anon:sess:<hash>`).
 * - Without one, nothing distinguishes two visitors, so the identity is
 *   per-request and unguessable (`anon:req:<uuid>`): it confers no ownership
 *   of private state - it cannot read, consume or approve anything that a
 *   different request created.
 *
 * It is NEVER a shared constant: a shared anonymous label would make every
 * visitor the owner of every other visitor's session, approval and receipt.
 */
export function anonymousPrincipal(sessionId?: string): Principal {
  if (sessionId) return { id: anonymousSessionId(sessionId), name: 'anonymous', scopes: [], anonymous: true };
  return { id: `anon:req:${randomUUID()}`, name: 'anonymous', scopes: [], anonymous: true };
}

/** Pull the key from `Authorization: Bearer <key>` or `X-Api-Key`. */
export function extractApiKey(req: Request): string | undefined {
  const authorization = req.headers.get('authorization');
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  return req.headers.get('x-api-key')?.trim() || undefined;
}

export function unauthorized(resourceMetadata?: string): Response {
  const challenge = resourceMetadata
    ? `Bearer realm="agentgate", resource_metadata="${resourceMetadata}"`
    : 'Bearer realm="agentgate"';
  return json(
    { error: 'unauthorized', message: 'Provide an API key: Authorization: Bearer *** or X-Api-Key: ***>' },
    401,
    { 'www-authenticate': challenge },
  );
}

/** Constant-time lookup of an API key in the configured list. */
export function matchApiKey(provided: string, keys: AuthOptions['keys'] = []): import('./types.ts').ApiKey | undefined {
  const candidate = digest(provided);
  return keys.find((key) => timingSafeEqual(digest(key.key), candidate));
}

/**
 * Resolve the caller. Rules:
 * - no credential → anonymous with no scopes, even if no keys are configured
 *   (or 401 when authentication is required and configured)
 * - a key presented → must be valid; scopes come from that key
 * - a bearer token → the built-in OAuth server first, then `verify`, then
 *   each configured authenticator in order
 */
export async function authenticate(
  req: Request,
  options: AuthOptions | undefined,
  verifyToken?: (token: string) => Principal | undefined | Promise<Principal | undefined>,
  resourceMetadata?: string,
): Promise<{ principal: Principal } | { response: Response }> {
  const keys = options?.keys ?? [];
  const provided = extractApiKey(req);
  if (!provided) {
    if (options?.required && (keys.length || verifyToken || options.authenticators?.length))
      return { response: unauthorized(resourceMetadata) };
    // Open gateways get no scopes: tools that declare scopes stay closed to
    // anonymous callers. Unscoped tools remain callable. The identity is
    // isolated per visitor (never a shared 'anon'), so it owns nothing that
    // another visitor created.
    return { principal: anonymousPrincipal(req.headers.get(SESSION_HEADER) ?? undefined) };
  }
  const match = matchApiKey(provided, keys);
  if (match) {
    // Ownership checks key on the id, so an unnamed key must still be unique:
    // derive it from the key itself instead of sharing 'api-key' with every other.
    const hash8 = createHash('sha256').update(provided).digest('hex').slice(0, 8);
    const name = match.name ?? `key-${hash8}`;
    return { principal: { id: `key:${hash8}`, name, scopes: match.scopes ?? ['*'], anonymous: false } };
  }
  const viaOauth = await verifyToken?.(provided);
  if (viaOauth) return { principal: viaOauth };
  const viaHook = await options?.verify?.(provided, req);
  if (viaHook) return { principal: viaHook };
  for (const authenticator of options?.authenticators ?? []) {
    const principal = await authenticator.authenticate(req);
    if (principal) return { principal };
  }
  return { response: unauthorized(resourceMetadata) };
}

/** Check a principal against the scopes a tool declares. */
export function hasScopes(principal: Principal, scopes: string[] | undefined): boolean {
  if (!scopes?.length) return true;
  if (principal.scopes.includes('*')) return true;
  return scopes.every((scope) => principal.scopes.includes(scope));
}

/** Fixed-window counter per client. Cheap, predictable, no dependencies. */
export class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();
  private verifying = new Map<string, number>();
  private readonly options: RateLimitOptions;

  constructor(options: RateLimitOptions) {
    this.options = options;
  }

  get max(): number {
    return this.options.max ?? 120;
  }

  /** True when quotas are enforced through a shared store. */
  get shared(): boolean {
    return Boolean(this.options.store);
  }

  /**
   * Check remaining address capacity before invoking a verifier. Hold a
   * process-local slot until the final charge completes, so overlapping
   * requests cannot all observe the same unused slot. Successful principals
   * pay only their own quota. The final shared increment remains atomic.
   */
  async checkCredential(address: string, identify: () => Promise<string>): Promise<ReturnType<RateLimiter['check']>> {
    const now = Date.now();
    const windowMs = this.options.windowMs ?? 60_000;
    const start = Math.floor(now / windowMs) * windowMs;
    const pending = this.verifying.get(address) ?? 0;
    const blocked = (resetAt: number) => ({ ok: false, limit: this.max, remaining: 0, resetAt });
    const bucket = this.buckets.get(address);
    if (bucket && bucket.resetAt > now && bucket.count + pending >= this.max) return blocked(bucket.resetAt);
    if (pending >= this.max) return blocked(now + Math.min(1000, windowMs));
    this.verifying.set(address, pending + 1);
    try {
      if (this.options.store) {
        try {
          const used = await this.options.store.get<number>(`rate:${address}:${start}`) ?? 0;
          if (used + pending >= this.max) return blocked(start + windowMs);
        } catch {
          // The local fallback was checked above. checkShared still attempts
          // the atomic increment if only the store's read failed.
        }
      }
      return await this.checkShared(await identify());
    } finally {
      const left = (this.verifying.get(address) ?? 1) - 1;
      if (left) this.verifying.set(address, left);
      else this.verifying.delete(address);
    }
  }

  /**
   * Shared-quota check: one atomic counter per identity and window, so N
   * instances enforce the same limit. A fresh window starts at a fixed
   * boundary, which is exact but allows a burst across a boundary.
   */
  async checkShared(key: string): Promise<{ ok: boolean; limit: number; remaining: number; resetAt: number }> {
    const store = this.options.store;
    if (!store) return this.check(key);
    const now = Date.now();
    const windowMs = this.options.windowMs ?? 60_000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const resetAt = windowStart + windowMs;
    try {
      const count = await store.incr(`rate:${key}:${windowStart}`, Math.ceil((resetAt - now) / 1000) + 1);
      return { ok: count <= this.max, limit: this.max, remaining: Math.max(0, this.max - count), resetAt };
    } catch {
      // Quota state unavailable: keep a per-instance cap rather than none.
      return this.check(key);
    }
  }

  check(key: string): { ok: boolean; limit: number; remaining: number; resetAt: number } {
    const now = Date.now();
    const windowMs = this.options.windowMs ?? 60_000;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (this.buckets.size > 10_000) {
      for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
      // Still over the cap (a flood inside one window): drop oldest-inserted
      // buckets down to the cap instead of growing without bound.
      if (this.buckets.size > 10_000) {
        for (const k of this.buckets.keys()) {
          if (this.buckets.size <= 10_000) break;
          if (k !== key) this.buckets.delete(k);
        }
      }
    }
    return {
      ok: bucket.count <= this.max,
      limit: this.max,
      remaining: Math.max(0, this.max - bucket.count),
      resetAt: bucket.resetAt,
    };
  }
}

/**
 * Keep static API key quotas stable. Other verified callers share one quota
 * across token renewals. Anonymous and unverified callers use the client IP.
 * Forwarded headers are only believed when trustProxy is on, and the
 * socket address (passed by the adapter) wins over 'unknown'.
 * Only a token the auth layer would accept gets its own bucket: otherwise a
 * made-up bearer string would buy a fresh bucket per request.
 */
export function rateLimitKey(
  req: Request,
  options: { trustProxy?: boolean; remoteAddress?: string; isKnownToken?: (token: string) => boolean; principal?: Principal } = {},
): string {
  const principal = options.principal;
  if (principal && !principal.anonymous && principal.id) {
    return `principal:${createHash('sha256').update(principal.id).digest('hex')}`;
  }
  const key = extractApiKey(req);
  if (key && options.isKnownToken?.(key)) {
    return `key:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  }
  // Proxies APPEND the address they saw, so the rightmost entry is the one the
  // nearest trusted proxy wrote; the leftmost is client-controlled.
  const forwarded = options.trustProxy
    ? req.headers.get('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean).pop() || req.headers.get('x-real-ip')?.trim()
    : undefined;
  return `ip:${forwarded || options.remoteAddress || 'unknown'}`;
}
