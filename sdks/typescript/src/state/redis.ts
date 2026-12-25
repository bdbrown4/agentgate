/**
 * Redis-backed StateStore. You bring the client (ioredis, node-redis, ...);
 * this module only uses the handful of methods below, so the gateway keeps
 * zero runtime dependencies.
 *
 *   import { createClient } from 'redis';
 *   import { createRedisStore } from '@bdbrown4/agentgate/state/redis';
 *   const client = createClient();
 *   client.on('error', () => console.warn('Redis connection error'));
 *   const store = createRedisStore(await client.connect());
 */
import type { StateStore } from '../state.ts';
import { observeConnection } from './connection.ts';
import { sameStateJson } from './json.ts';

const SCAN_COUNT = 128;
type ScanPage = { cursor: string | number; keys: string[] } | [string | number, string[]];

/** The subset of a Redis client the adapter needs. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  mGet?(keys: string[]): Promise<(string | null)[]>;
  mget?(...keys: string[]): Promise<(string | null)[]>;
  /** Argument shape differs by client: node-redis takes an options object
   *  ({ PX }), ioredis takes positional arguments ('PX', ms). The adapter
   *  detects the client shape. */
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  /** Optional: millisecond expiry, used when present so sub-second TTLs work. */
  pexpire?(key: string, ms: number): Promise<unknown>;
  /** node-redis exposes the same command with camel-case spelling. */
  pExpire?(key: string, ms: number): Promise<unknown>;
  /** Required by list/clear. node-redis types the cursor as a number (v4)
   *  or a Redis argument (v5+). It returns an object, ioredis a pair. */
  scan?(cursor: string | number | Uint8Array, ...args: unknown[]): Promise<ScanPage>;
  /** @deprecated No longer used. Custom adapters should implement scan instead. */
  keys?(pattern: string): Promise<string[]>;
  /** Optional: atomic get-and-delete. node-redis spells it getDel, ioredis
   *  getdel (Redis 6.2+). Without either, uses EVAL or a non-atomic get+del. */
  getdel?(key: string): Promise<string | null>;
  getDel?(key: string): Promise<string | null>;
  /** Optional: run a Lua script atomically (EVAL). Enables compareAndSet.
   *  Argument shape differs by client (node-redis { keys, arguments },
   *  ioredis numkeys + positional); the adapter detects the shape. */
  eval?(script: string, ...args: unknown[]): Promise<unknown>;
}

export interface RedisStoreOptions {
  /** Key namespace so several gateways can share one Redis. Default 'agentgate:'. */
  prefix?: string;
}

export function createRedisStore(client: RedisLike, options: RedisStoreOptions = {}): StateStore {
  observeConnection(client, 'Redis');
  const namespace = options.prefix ?? 'agentgate:';
  const k = (key: string) => `${namespace}${key}`;
  // node-redis (v4+) and ioredis take different argument shapes for the same
  // commands. node-redis exposes boolean isOpen/isReady and takes option
  // objects (SET ... { PX: ms }, EVAL { keys, arguments }); ioredis exposes a
  // string status and takes positional arguments (SET ... 'PX', ms,
  // EVAL script numkeys key... arg...). Detect the client once by shape.
  const isNodeRedis =
    typeof (client as { isOpen?: unknown }).isOpen === 'boolean' ||
    typeof (client as { isReady?: unknown }).isReady === 'boolean';

  async function* scanPages(prefix: string): AsyncGenerator<string[]> {
    if (!client.scan) throw new TypeError('Redis list() and clear() require a client with SCAN support.');
    // StateStore prefixes are literal strings. MATCH uses Redis glob syntax.
    const pattern = prefix.replace(/[\\*?\[\]]/g, '\\$&') + '*';
    let cursor = '0';
    do {
      const page = isNodeRedis
        ? await client.scan(cursor, { MATCH: pattern, COUNT: SCAN_COUNT })
        : await client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT);
      const [next, keys] = Array.isArray(page) ? page : [page.cursor, page.keys];
      // The cursor can exceed JS integer precision. An empty page may still
      // have a successor, so only cursor zero ends the iteration.
      cursor = String(next);
      yield keys.filter((key) => key.startsWith(prefix));
    } while (cursor !== '0');
  }

  const runSet = (key: string, value: string, ttlMs?: number): Promise<unknown> => {
    const set = client.set as unknown as (...args: unknown[]) => Promise<unknown>;
    if (ttlMs === undefined) return set.call(client, key, value);
    if (isNodeRedis) return set.call(client, key, value, { PX: ttlMs });
    return set.call(client, key, value, 'PX', ttlMs);
  };

  const runEval = (script: string, keys: string[], args: string[]): Promise<unknown> => {
    if (isNodeRedis) {
      const evalWithOptions = client.eval as unknown as (
        s: string,
        o: { keys: string[]; arguments: string[] },
      ) => Promise<unknown>;
      return evalWithOptions.call(client, script, { keys, arguments: args });
    }
    const evalPositional = client.eval as unknown as (
      s: string,
      numKeys: number,
      ...rest: Array<string | number>
    ) => Promise<unknown>;
    return evalPositional.call(client, script, keys.length, ...keys, ...args);
  };

  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const raw = await client.get(k(key));
      return raw === null ? undefined : (JSON.parse(raw) as T);
    },

    async getMany<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]> {
      if (!keys.length) return [];
      const names = keys.map(k);
      const values = client.mGet ? await client.mGet(names) : client.mget ? await client.mget(...names)
        : await Promise.all(names.map(key => client.get(key)));
      return values.map(raw => raw === null ? undefined : JSON.parse(raw) as T);
    },

    async set<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<void> {
      const ttlMs = ttlSeconds !== undefined ? Math.max(1, Math.round(ttlSeconds * 1000)) : undefined;
      await runSet(k(key), JSON.stringify(value), ttlMs);
    },

    async delete(key: string): Promise<void> {
      await client.del(k(key));
    },

    async add<T = unknown>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
      const ttlMs = ttlSeconds !== undefined ? Math.max(1, Math.round(ttlSeconds * 1000)) : undefined;
      const set = client.set as unknown as (...args: unknown[]) => Promise<unknown>;
      const stored = isNodeRedis
        ? await set.call(client, k(key), JSON.stringify(value), ttlMs !== undefined ? { NX: true, PX: ttlMs } : { NX: true })
        : await set.call(client, k(key), JSON.stringify(value), ...(ttlMs !== undefined ? ['PX', ttlMs] : []), 'NX');
      return stored !== null;
    },

    async incr(key: string, ttlSeconds?: number): Promise<number> {
      if (ttlSeconds !== undefined && client.eval) {
        const ms = Math.max(1, Math.round(ttlSeconds * 1000));
        if (!Number.isSafeInteger(ms)) throw new RangeError('Invalid counter lifetime');
        return Number(await runEval(INCR_SCRIPT, [k(key)], [String(ms)]));
      }
      if (ttlSeconds !== undefined) {
        // SET NX PX creates an expiring key atomically even on a client
        // without scripting. Incrementing it keeps the original deadline.
        const ms = Math.max(1, Math.round(ttlSeconds * 1000));
        const created = isNodeRedis ? await client.set(k(key), '1', { NX: true, PX: ms })
          : await client.set(k(key), '1', 'PX', ms, 'NX');
        if (created !== null) return 1;
      }
      const next = await client.incr(k(key));
      if (next === 1 && ttlSeconds !== undefined) {
        const expireMs = client.pExpire ?? client.pexpire;
        if (expireMs) await expireMs.call(client, k(key), Math.max(1, Math.round(ttlSeconds * 1000)));
        else await client.expire(k(key), Math.max(1, Math.ceil(ttlSeconds)));
      }
      return next;
    },

    async take<T = unknown>(key: string): Promise<T | undefined> {
      const redisKey = k(key);
      const getAndDelete = client.getDel ?? client.getdel;
      if (getAndDelete) {
        const raw = await getAndDelete.call(client, redisKey);
        return raw === null ? undefined : (JSON.parse(raw) as T);
      }
      if (client.eval) {
        // Atomic even on servers older than GETDEL (Redis 6.2).
        const raw = await runEval(TAKE_SCRIPT, [redisKey], []);
        return raw === null ? undefined : (JSON.parse(String(raw)) as T);
      }
      // Last resort: not atomic - the approval gate refuses such a store.
      const raw = await client.get(redisKey);
      if (raw === null) return undefined;
      await client.del(redisKey);
      return JSON.parse(raw) as T;
    },
    takeIsAtomic: (client.getDel ?? client.getdel ?? client.eval) !== undefined,

    async list(prefix = ''): Promise<string[]> {
      const matches = new Set<string>();
      for await (const page of scanPages(k(prefix))) {
        for (const key of page) matches.add(key.slice(namespace.length));
      }
      return [...matches].sort();
    },

    async clear(): Promise<void> {
      for await (const page of scanPages(namespace)) {
        // COUNT is a hint, so bound each DEL separately even on large pages.
        for (let i = 0; i < page.length; i += SCAN_COUNT) {
          await client.del(page.slice(i, i + SCAN_COUNT));
        }
      }
    },

    // Only offered when the client can EVAL: a Lua script is the one way to
    // compare-and-set atomically in Redis. Without it the caller falls back
    // to a documented non-atomic read-then-write.
    ...(client.eval
      ? {
          async compareAndSet<T = unknown>(key: string, expected: T, next: T, ttlSeconds?: number): Promise<boolean> {
            const ttl = ttlSeconds !== undefined ? String(Math.max(1, Math.round(ttlSeconds * 1000))) : '';
            const before = JSON.stringify(expected);
            if (before === undefined) return false;
            const write = async (raw: string) =>
              Number(await runEval(CAS_SCRIPT, [k(key)], [raw, JSON.stringify(next) ?? 'null', ttl])) === 1;
            if (await write(before)) return true;
            const raw = await client.get(k(key));
            return raw !== null && raw !== before && sameStateJson(raw, before) && write(raw);
          },
        }
      : {}),
  };
}

// A disconnected client cannot leave an immortal counter between commands.
const INCR_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('PTTL', KEYS[1]) == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return n
`;

// KEYS[1] = key; ARGV[1] = expected JSON; ARGV[2] = next JSON; ARGV[3] = TTL ms ('' = keep).
// A plain SET clears the TTL in Redis, so a conditional update without an
// explicit TTL must re-apply the remaining one: an update can never turn an
// expiring record into an immortal one.
const CAS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if (not current) or current ~= ARGV[1] then return 0 end
if ARGV[3] ~= '' then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
else
  local pttl = redis.call('PTTL', KEYS[1])
  if pttl == 0 then return 0 end
  if pttl and pttl > 0 then
    redis.call('SET', KEYS[1], ARGV[2], 'PX', pttl)
  else
    redis.call('SET', KEYS[1], ARGV[2])
  end
end
return 1
`;

// KEYS[1] = key. Return the value and delete it in one atomic step.
const TAKE_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if v then redis.call('DEL', KEYS[1]) end
return v
`;
