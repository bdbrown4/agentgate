import { createHash, timingSafeEqual } from 'node:crypto';
import { json, type AuthOptions, type Principal, type RateLimitOptions } from './types.ts';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Pull the key from `Authorization: Bearer <key>` or `X-Api-Key`. */
export function extractApiKey(req: Request): string | undefined {
  const authorization = req.headers.get('authorization');
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match) return match[1].trim();
  }
  return req.headers.get('x-api-key')?.trim() || undefined;
}

export function unauthorized(): Response {
  return json(
    { error: 'unauthorized', message: 'Provide an API key: Authorization: Bearer <key> or X-Api-Key: <key>' },
    401,
    { 'www-authenticate': 'Bearer realm="agentgate"' },
  );
}

/**
 * Resolve the caller. Rules:
 * - no keys configured → anonymous with full access (open gateway)
 * - keys configured, nothing presented → anonymous with no scopes (or 401 if required)
 * - a key presented → must be valid; scopes come from that key
 */
export function authenticate(req: Request, options: AuthOptions | undefined): { principal: Principal } | { response: Response } {
  const keys = options?.keys ?? [];
  const provided = extractApiKey(req);
  if (!provided) {
    if (options?.required && keys.length) return { response: unauthorized() };
    return { principal: { name: 'anonymous', scopes: keys.length ? [] : ['*'], anonymous: true } };
  }
  const candidate = digest(provided);
  const match = keys.find((key) => timingSafeEqual(digest(key.key), candidate));
  if (!match) return { response: unauthorized() };
  return { principal: { name: match.name ?? 'api-key', scopes: match.scopes ?? ['*'], anonymous: false } };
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
  private readonly options: RateLimitOptions;

  constructor(options: RateLimitOptions) {
    this.options = options;
  }

  get max(): number {
    return this.options.max ?? 120;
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
    }
    return {
      ok: bucket.count <= this.max,
      limit: this.max,
      remaining: Math.max(0, this.max - bucket.count),
      resetAt: bucket.resetAt,
    };
  }
}

/** Limit per API key when one is presented, otherwise per client IP. */
export function rateLimitKey(req: Request): string {
  const key = extractApiKey(req);
  if (key) return `key:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return `ip:${forwarded || req.headers.get('x-real-ip') || 'unknown'}`;
}
