/**
 * Redis-backed StateStore. You bring the client (ioredis, node-redis, ...);
 * this module only uses the handful of methods below, so the gateway keeps
 * zero runtime dependencies.
 *
 *   import { createClient } from 'redis';
 *   import { createRedisStore } from '@bdbrown4/agentgate/state/redis';
 *   const store = createRedisStore(await createClient().connect());
 */
import type { StateStore } from '../state.ts';

/** The subset of a Redis client the adapter needs. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { EX?: number; PX?: number }): Promise<unknown>;
  del(keys: string | string[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  /** Optional: millisecond expiry, used when present so sub-second TTLs work. */
  pexpire?(key: string, ms: number): Promise<unknown>;
  keys(pattern: string): Promise<string[]>;
  /** Optional: atomic get-and-delete (Redis 6.2+). Falls back to get+del. */
  getdel?(key: string): Promise<string | null>;
}

export interface RedisStoreOptions {
  /** Key namespace so several gateways can share one Redis. Default 'agentgate:'. */
  prefix?: string;
}

export function createRedisStore(client: RedisLike, options: RedisStoreOptions = {}): StateStore {
  const namespace = options.prefix ?? 'agentgate:';
  const k = (key: string) => `${namespace}${key}`;

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const raw = await client.get(k(key));
      return raw === null ? undefined : (JSON.parse(raw) as T);
    },

    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      const ttl = ttlSeconds !== undefined ? { PX: Math.max(1, Math.round(ttlSeconds * 1000)) } : undefined;
      await client.set(k(key), JSON.stringify(value), ttl);
    },

    async delete(key: string): Promise<void> {
      await client.del(k(key));
    },

    async incr(key: string, ttlSeconds?: number): Promise<number> {
      const next = await client.incr(k(key));
      if (next === 1 && ttlSeconds !== undefined) {
        if (client.pexpire) await client.pexpire(k(key), Math.max(1, Math.round(ttlSeconds * 1000)));
        else await client.expire(k(key), Math.max(1, Math.ceil(ttlSeconds)));
      }
      return next;
    },

    async take<T = unknown>(key: string): Promise<T | undefined> {
      const redisKey = k(key);
      if (client.getdel) {
        const raw = await client.getdel(redisKey);
        return raw === null ? undefined : (JSON.parse(raw) as T);
      }
      // Older servers: not perfectly atomic, so prefer a client with getdel.
      const raw = await client.get(redisKey);
      if (raw === null) return undefined;
      await client.del(redisKey);
      return JSON.parse(raw) as T;
    },

    async list(prefix = ''): Promise<string[]> {
      const keys = await client.keys(`${k(prefix)}*`);
      return keys.map((key) => key.slice(namespace.length)).sort();
    },

    async clear(): Promise<void> {
      const keys = await client.keys(`${namespace}*`);
      if (keys.length) await client.del(keys);
    },
  };
}
