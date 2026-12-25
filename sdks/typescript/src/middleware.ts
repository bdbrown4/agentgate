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
    { error: 'unauthorized', message: 'Send a bearer token in Authorization or an API key in X-Api-Key.' },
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
 *   (or 401 when authentication is required)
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
    if (options?.required)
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
   * Bound concurrent verification without pre-charging the anonymous quota.
   * Only failed credentials consume the failure bucket. A saturated address
   * (including a shared proxy) cannot spend a verified principal's window.
   */
  async checkCredential(address: string, identify: () => Promise<string | undefined>,
    units?: () => Promise<number>): Promise<ReturnType<RateLimiter['check']>> {
    const pending = this.verifying.get(address) ?? 0;
    // Without an address we can only set a process-wide work limit. Keep
    // this independent of a potentially tiny per-principal request quota.
    const capacity = address === 'unattributed' ? 64 : Math.min(64, this.max);
    if (pending >= capacity) return { ok: false, limit: this.max, remaining: 0, resetAt: Date.now() + 1000 };
    this.verifying.set(address, pending + 1);
    try {
      const verified = await identify();
      // Give verifiers the original unread request, even with batch accounting.
      return await this.checkShared(verified ?? 'failed:' + address, verified && units ? await units() : 1);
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
  async checkShared(key: string, units = 1): Promise<{ ok: boolean; limit: number; remaining: number; resetAt: number }> {
    if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('Expected a positive quota cost');
    const store = this.options.store;
    if (!store) return this.check(key, units);
    const now = Date.now();
    const windowMs = this.options.windowMs ?? 60_000;
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const resetAt = windowStart + windowMs;
    const name = `rate:${key}:${windowStart}`;
    const ttl = Math.ceil((resetAt - now) / 1000) + 1;
    let expired = false;
    const reserve = async () => {
      if (units === 1) return store.incr(name, ttl);
      if (store.add && store.compareAndSet) {
        // Reserve the entire legacy batch, racing safely with single INCRs.
        for (let i = 0; i < 64 && !expired; i++) {
          const previous = await store.get<number>(name);
          if (expired || (previous != null && !Number.isSafeInteger(previous))) break;
          const count = (previous ?? 0) + units;
          if (previous === undefined ? await store.add(name, count, ttl)
            : await store.compareAndSet(name, previous, count, ttl)) return count;
        }
        return this.max + 1;
      }
      // Older custom stores only guarantee single, atomic increments.
      let count = 0;
      for (let i = 0; i < units && count <= this.max && !expired; i++) count = await store.incr(name, ttl);
      return count;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const count = await Promise.race([reserve(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('Quota store timed out')); }, 500);
      })]);
      return { ok: count <= this.max, limit: this.max, remaining: Math.max(0, this.max - count), resetAt };
    } catch {
      // Quota state unavailable: keep a per-instance cap rather than none.
      return this.check(key, units);
    } finally {
      clearTimeout(timer);
    }
  }

  check(key: string, units = 1): { ok: boolean; limit: number; remaining: number; resetAt: number } {
    if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('Expected a positive quota cost');
    const now = Date.now();
    const windowMs = this.options.windowMs ?? 60_000;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += units;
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
 * socket address (passed by the adapter) wins over the anonymous fallback.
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
  const address = rateLimitAddress(req, options);
  return address ? 'ip:' + address : 'unattributed';
}

/** Return only an address, never a caller-chosen port or an entire proxy chain. */
export function rateLimitAddress(req: Request, options: { trustProxy?: boolean; remoteAddress?: string }): string | undefined {
  const forwarded = options.trustProxy
    ? req.headers.get('x-forwarded-for')?.split(',').map(s => s.trim()).filter(Boolean).pop() || req.headers.get('x-real-ip')
    : undefined;
  return canonicalIp(forwarded) ?? canonicalIp(options.remoteAddress);
}

function canonicalIp(input?: string | null): string | undefined {
  const value = input?.trim();
  if (!value) return undefined;
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/.exec(value)?.[1];
  if (ipv4) {
    const octets = ipv4.split('.').map(Number);
    return octets.every(n => n <= 255) ? octets.join('.') : undefined;
  }
  const ip = /^\[([\da-f:.]+)\](?::\d{1,5})?$/i.exec(value)?.[1] ?? value;
  if (!/^[\da-f:.]+$/i.test(ip) || !ip.includes(':')) return undefined;
  try {
    const host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(host);
    if (!mapped) return host;
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  } catch { return undefined; }
}
