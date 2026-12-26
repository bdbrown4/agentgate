export { createMcpAnalytics, type McpAnalytics, type McpAnalyticsOptions, type McpCount,
  type McpSource, type McpOutcome } from './mcp-analytics.ts';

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
  'mcp-connection-alias': '/.well-known/mcp/server-card.json',
  'webmcp-script': '/webmcp.js',
} as const;
Object.freeze(documentPaths);

const rootDocuments = ['catalog', 'mcp-connection-alias', 'mcp-tool-card'] as const;
export type AgentSurface = keyof typeof documentPaths | 'mcp' | 'a2a' | 'markdown' | 'homepage'
  | 'ucp-profile' | 'ucp-mcp' | 'ucp-search' | 'ucp-lookup' | 'ucp-product'
  | `root-${typeof rootDocuments[number]}`;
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
  /**
   * Also count GET/HEAD on / (including human visits). With basePath set,
   * distinguish domain-root catalog and well-known MCP card requests from
   * the mounted documents. Supply the original request on rewrites.
   */
  domainRoot?: boolean;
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
  const domainRoot = options.domainRoot === true;
  paths.set('/.well-known/ucp', 'ucp-profile');
  paths.set('/ucp/mcp', 'ucp-mcp');
  paths.set('/ucp/catalog/search', 'ucp-search');
  paths.set('/ucp/catalog/lookup', 'ucp-lookup');
  paths.set('/ucp/catalog/product', 'ucp-product');
  if (domainRoot) {
    paths.set('/', 'homepage');
    if (prefix) for (const key of rootDocuments) paths.set(documentPaths[key], `root-${key}`);
  }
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
    const incoming = domainRoot && original ? original : request;
    const method = incoming.method;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') return;
    let surface: AgentSurface | undefined;
    try {
      surface = markdown ? 'markdown' : paths.get(new URL(incoming.url).pathname);
      if (!surface && incoming !== request) surface = paths.get(new URL(request.url).pathname);
    } catch { return; }
    if (!surface || (method === 'POST' && surface !== 'mcp' && surface !== 'a2a'
        && (!surface.startsWith('ucp-') || surface === 'ucp-profile'))) return;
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
