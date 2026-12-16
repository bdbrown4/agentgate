/** Application counters use fixed labels. Never put a request value in an event. */
export const documentPaths = {
  llms: '/llms.txt',
  'agents-md': '/agents.md',
  agents: '/agents',
  catalog: '/.well-known/ai-catalog.json',
  'a2a-card': '/.well-known/agent-card.json',
  'a2a-alias': '/.well-known/agent.json',
  'mcp-tool-card': '/.well-known/mcp-server-card.json',
  'mcp-connection-card': '/mcp/server-card',
  'webmcp-script': '/webmcp.js',
} as const;
Object.freeze(documentPaths);

export type AgentSurface = keyof typeof documentPaths | 'mcp' | 'a2a' | 'markdown';
export interface AgentCount {
  /** Start of the UTC hour, in milliseconds since the Unix epoch. */
  hour: number;
  surface: AgentSurface;
  method: 'GET' | 'HEAD' | 'POST';
  /** HTTP status only. A successful protocol response may contain a tool error. */
  outcome: 'served' | 'error';
  count: number;
}
export interface AgentCounterOptions {
  basePath?: string;
  /** Independent one-request deltas for a host-owned sink. */
  onCount?: (delta: Readonly<AgentCount>) => unknown;
  /** Keep this many hours, including the current hour. Defaults to 24. */
  hours?: number;
}
export interface CountOptions {
  /** Use only on the host's negotiated public Markdown route. */
  markdown?: boolean;
  /** Pass the outer request on rewrites so both handlers count it only once. */
  original?: Request;
}

/** All storage is local to this instance. No timers, persistence or automatic instrumentation. */
export function createAgentCounter(options: AgentCounterOptions = {}) {
  const hours = options.hours ?? 24;
  if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new RangeError('hours must be 1 through 24');
  const prefix = (options.basePath ?? '').replace(/^\/+|\/+$/g, '');
  const paths = new Map<string, AgentSurface>();
  const routes = { ...documentPaths, mcp: '/mcp', a2a: '/a2a' };
  for (const [key, route] of Object.entries(routes)) paths.set((prefix ? '/' + prefix : '') + route, key as AgentSurface);
  const seen = new WeakSet<Request>();
  const buckets = new Map<number, Map<string, AgentCount>>();
  const HOUR = 3_600_000;
  function prune() {
    const current = Math.floor(Date.now() / HOUR) * HOUR;
    for (const hour of buckets.keys()) if (hour <= current - hours * HOUR || hour > current) buckets.delete(hour);
    return current;
  }

  function record(request: Request, status: number, { markdown, original }: CountOptions = {}): void {
    if (seen.has(request) || (original && seen.has(original))) return;
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return;
    let path: string;
    try { path = new URL(request.url).pathname; } catch { return; }
    const surface = markdown ? 'markdown' : paths.get(path);
    if (!surface || (method === 'POST' && surface !== 'mcp' && surface !== 'a2a')) return;
    seen.add(request);
    if (original) seen.add(original);
    const hour = prune();
    const outcome = status >= 200 && status < 400 ? 'served' : 'error';
    const key = surface + ':' + method + ':' + outcome;
    const bucket = buckets.get(hour) ?? new Map<string, AgentCount>();
    buckets.set(hour, bucket);
    const delta: AgentCount = { hour, surface, method, outcome, count: 1 };
    bucket.set(key, { ...delta, count: (bucket.get(key)?.count ?? 0) + 1 });
    if (options.onCount) {
      try { void Promise.resolve(options.onCount(Object.freeze(delta))).catch(() => {}); }
      catch { /* A failed metrics sink cannot break a response. */ }
    }
  }

  function snapshot(): AgentCount[] {
    prune();
    return Array.from(buckets.values()).flatMap(bucket => Array.from(bucket.values(), entry => ({ ...entry })));
  }
  return { record, snapshot };
}
