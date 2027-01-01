import type { JsonObject } from './json-object.ts';

/** Opt-in MCP operation totals. No client, session or tool identifiers. */
export type McpSource = 'unattributed' | 'monitor' | 'test' | 'referral';
export type McpOutcome = 'success' | 'error' | 'pending' | 'cancelled';
export interface McpCount {
  /** Start of the UTC hour in milliseconds since the Unix epoch. */
  hour: number;
  method: 'initialize' | 'server/discover' | 'tools/list' | 'tools/call';
  protocol: 'legacy' | 'modern';
  source: McpSource;
  outcome: McpOutcome;
  count: number;
}
export interface McpAnalyticsOptions {
  /** Including the current UTC hour. Default 24, range 1–24. */
  hours?: number;
  /** Synchronous, host-owned classification. Hints are never authorization. */
  classify?: (request: Request) => McpSource;
  /** One fixed-label increment per dispatched operation. */
  onCount?: (delta: Readonly<McpCount>) => unknown;
}
export interface McpAnalytics {
  /** Detached totals local to this instance, in no particular order. */
  snapshot(): McpCount[];
}

const HOUR = 3_600_000;
type Recorder = (request: Request, method: McpCount['method'], modern: boolean, outcome: McpOutcome) => void;
const recorders = new WeakMap<McpAnalytics, Recorder>();

/** Pass this instance to the gateway's mcpAnalytics option. No network I/O or timers. */
export function createMcpAnalytics(options: McpAnalyticsOptions = {}): McpAnalytics {
  const hours = options.hours ?? 24;
  if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new RangeError('hours must be 1 through 24');
  const buckets = new Map<number, Map<string, McpCount>>();
  function prune() {
    const current = Math.floor(Date.now() / HOUR) * HOUR;
    for (const hour of buckets.keys()) if (hour <= current - hours * HOUR || hour > current) buckets.delete(hour);
    return current;
  }
  const counter = {
    snapshot() {
      prune();
      return Array.from(buckets.values()).flatMap(bucket => Array.from(bucket.values(), row => ({ ...row })));
    },
  };
  recorders.set(counter, (request, method, modern, outcome) => {
    let source: McpSource = 'unattributed';
    try {
      const hint: unknown = options.classify?.(request);
      if (hint === 'monitor' || hint === 'test' || hint === 'referral') source = hint;
      else if (hint instanceof Promise) void hint.catch(() => {});
    } catch { /* Absent or broken classifiers have the same fallback. */ }
    const hour = prune();
    const protocol = modern ? 'modern' : 'legacy';
    const key = [method, protocol, source, outcome].join(':');
    const bucket = buckets.get(hour) ?? new Map<string, McpCount>();
    buckets.set(hour, bucket);
    const delta: McpCount = { hour, method, protocol, source, outcome, count: 1 };
    bucket.set(key, { ...delta, count: (bucket.get(key)?.count ?? 0) + 1 });
    if (options.onCount) {
      try { void Promise.resolve(options.onCount(Object.freeze(delta))).catch(() => {}); }
      catch { /* Metrics cannot break a response. */ }
    }
  });
  return counter;
}

/** @internal Count once per eligible operation, before transport framing. */
export function recordMcp(counter: McpAnalytics, request: Request, body: JsonObject, modern: boolean, outcome: McpOutcome) {
  if (body.jsonrpc !== '2.0' || (typeof body.id !== 'string' && !Number.isSafeInteger(body.id))) return;
  const method = body.method;
  if (method === 'initialize' || method === 'server/discover' || method === 'tools/list' || method === 'tools/call') {
    recorders.get(counter)?.(request, method, modern, outcome);
  }
}
