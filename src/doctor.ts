import { VERSION } from './version.ts';
import { parseLinkHeader } from './discovery.ts';

/**
 * AgentGate Doctor: probe a deployed site over HTTP and report whether its
 * agent discovery is truthful and reachable.
 *
 * Doctor is a CLIENT. It never imports the gateway, never touches the
 * registry, and never calls a business tool: it only reads discovery
 * documents and performs the MCP handshake plus tools/list.
 */

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

/** Where a destination was found, best evidence first. */
export type DiscoverySource = 'body-link' | 'head-metadata' | 'http-header' | 'conventional-fallback' | 'ai-catalog';

export interface DoctorCheck {
  /** Stable identifier; scripts may assert on it. */
  id: string;
  title: string;
  status: DoctorCheckStatus;
  expected?: string;
  observed?: string;
  discoverySource?: DiscoverySource;
  remediation?: string;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  skip: number;
}

export interface DoctorHandshake {
  method: 'server/discover' | 'initialize';
  protocolVersion?: string;
  serverName?: string;
  session: boolean;
}

export interface DoctorReport {
  /** Bump only for a breaking change to the JSON shape. */
  schemaVersion: 1;
  tool: 'agentgate-doctor';
  agentgate: string;
  url: string;
  origin: string;
  /** True when the run could not finish (e.g. the homepage was unreachable). */
  incomplete: boolean;
  /** Completed and no check failed. Warnings and skips do not fail a run. */
  ok: boolean;
  checks: DoctorCheck[];
  summary: DoctorSummary;
  /** Tools the caller can list (anonymous when no credentials are sent). Names only - never arguments or results. */
  tools: { listed: string[]; count: number };
  handshake?: DoctorHandshake;
  /** MCP requests Doctor made by design: handshake + list, never a call. */
  toolCalls: 0;
  durationMs: number;
}

export type DoctorSurface = 'mcp' | 'a2a' | 'llmsTxt' | 'aiCatalog' | 'guides';

export interface DoctorOptions {
  /** Headers sent on every request, e.g. { authorization: 'Bearer ...' } for a protected site. */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /** Total wall-clock budget for the whole run in milliseconds. Default 30000. */
  maxDurationMs?: number;
  /** Redirects followed per request. Default 3. */
  maxRedirects?: number;
  /** Largest response body Doctor will read. Default 512 KiB. */
  maxResponseBytes?: number;
  /** Follow redirects to another origin. Default false: discovery stays on the site's origin. */
  allowCrossOrigin?: boolean;
  /** Surfaces the site does not run; their checks are skipped instead of failed. */
  disabledSurfaces?: DoctorSurface[];
  /** Tool names that must appear in tools/list (e.g. a known public tool). */
  expectedTools?: string[];
}

/** Invalid arguments: the CLI maps this to exit code 2. */
export class DoctorUsageError extends Error {}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_DURATION_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 512 * 1024;

const MCP_PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const MCP_CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
/** The newest revision this SDK speaks. Doctor is built by the same release. */
const MCP_MODERN_VERSION = '2026-07-28';
const MCP_LEGACY_VERSION = '2025-06-18';

interface Fetched {
  url: string;
  status: number;
  contentType: string;
  body: string;
  headers: Headers;
  redirected: boolean;
}

interface DoctorState {
  options: Required<Pick<DoctorOptions, 'timeoutMs' | 'maxRedirects' | 'maxResponseBytes' | 'allowCrossOrigin'>> & DoctorOptions;
  /** Epoch ms after which no new request starts (the run's total time budget). */
  deadline: number;
  origin: string;
  checks: DoctorCheck[];
  tools: string[];
  handshake?: DoctorHandshake;
  incomplete: boolean;
  originViolation?: string;
}

function add(state: DoctorState, check: DoctorCheck): DoctorCheck {
  state.checks.push(check);
  return check;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || /aborted|timeout/i.test(error.message)) return 'timed out';
    return error.message;
  }
  return String(error);
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`response exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * fetch with Doctor's bounds: per-request timeout, a redirect cap that stays
 * on the site's origin unless explicitly allowed, and a response size cap.
 */
async function boundedFetch(state: DoctorState, target: string, init: RequestInit = {}): Promise<Fetched> {
  const remaining = state.deadline - Date.now();
  if (remaining <= 0) throw new Error('exceeded the total time budget for this run');
  const origin = new URL(state.origin).origin;
  let current = new URL(target);
  for (let redirects = 0; ; redirects++) {
    const res = await fetch(current, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.min(state.options.timeoutMs, remaining)),
      headers: { ...(state.options.headers ?? {}), ...(init.headers as Record<string, string> | undefined) },
    });
    const location = res.headers.get('location');
    if (location && res.status >= 300 && res.status < 400) {
      const next = new URL(location, current);
      if (next.origin !== origin && !state.options.allowCrossOrigin) {
        state.originViolation = `${next.origin} (from ${current})`;
        throw new Error(`redirect leaves ${origin}: ${next.origin}`);
      }
      if (redirects >= state.options.maxRedirects) throw new Error(`more than ${state.options.maxRedirects} redirects`);
      current = next;
      continue;
    }
    return {
      url: current.toString(),
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      headers: res.headers,
      body: await readCapped(res, state.options.maxResponseBytes),
      redirected: redirects > 0,
    };
  }
}

// ── Homepage link extraction ────────────────────────────────────────

interface FoundLink {
  href: string;
  source: DiscoverySource;
  /** Present only in a client-side script: invisible without JS. */
  requiresJs?: boolean;
}

const decodeEntities = (value: string) =>
  value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

function htmlLinks(html: string): { anchors: string[]; metadata: string[]; scripts: string } {
  const attr = (tag: string, name: string): string | undefined => {
    const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return match ? decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : undefined;
  };
  const anchors: string[] = [];
  for (const tag of html.match(/<a\b[^>]*>/gi) ?? []) {
    const href = attr(tag, 'href');
    if (href) anchors.push(href);
  }
  const metadata: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const href = attr(tag, 'href');
    if (href) metadata.push(href);
  }
  const scripts = (html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? []).join('\n');
  return { anchors, metadata, scripts };
}

type DestinationKey =
  | 'guides.agents'
  | 'guides.agents-md'
  | 'llms-txt'
  | 'ai-catalog'
  | 'mcp.endpoint'
  | 'mcp.tool-card'
  | 'a2a.agent-card';

const DESTINATIONS: Record<DestinationKey, { title: string; matches: (pathname: string) => boolean; conventional: (url: URL) => string[] }> = {
  'guides.agents': {
    title: 'Agent guide (/agents)',
    matches: (p) => /\/agents$/.test(p),
    conventional: (url) => [new URL('agents', directory(url)).toString()],
  },
  'guides.agents-md': {
    title: 'Agent guide Markdown (/agents.md)',
    matches: (p) => /\/agents\.md$/.test(p),
    conventional: (url) => [new URL('agents.md', directory(url)).toString()],
  },
  'llms-txt': {
    title: 'llms.txt',
    matches: (p) => /\/llms\.txt$/.test(p),
    conventional: (url) => [new URL('llms.txt', directory(url)).toString()],
  },
  'ai-catalog': {
    title: 'AI Catalog',
    matches: (p) => p.endsWith('/.well-known/ai-catalog.json'),
    conventional: (url) => [new URL('/.well-known/ai-catalog.json', url).toString()],
  },
  'mcp.endpoint': {
    title: 'MCP endpoint',
    matches: (p) => /\/mcp$/.test(p),
    conventional: (url) => [new URL('mcp', directory(url)).toString()],
  },
  'mcp.tool-card': {
    title: 'MCP tool card',
    matches: (p) => p.endsWith('/.well-known/mcp-server-card.json'),
    conventional: (url) => [new URL('/.well-known/mcp-server-card.json', url).toString()],
  },
  'a2a.agent-card': {
    title: 'A2A agent card',
    matches: (p) => p.endsWith('/.well-known/agent-card.json') || p.endsWith('/.well-known/agent.json'),
    conventional: (url) => [new URL('/.well-known/agent-card.json', url).toString()],
  },
};

const SURFACE_OF: Record<DestinationKey, DoctorSurface> = {
  'guides.agents': 'guides',
  'guides.agents-md': 'guides',
  'llms-txt': 'llmsTxt',
  'ai-catalog': 'aiCatalog',
  'mcp.endpoint': 'mcp',
  'mcp.tool-card': 'mcp',
  'a2a.agent-card': 'a2a',
};

function directory(url: URL): URL {
  const copy = new URL(url.toString());
  if (!copy.pathname.endsWith('/')) copy.pathname = copy.pathname.replace(/[^/]*$/, '');
  return copy;
}

function classify(href: string, base: URL): DestinationKey | undefined {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return undefined;
  }
  if (url.origin !== base.origin) return undefined;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  for (const [key, destination] of Object.entries(DESTINATIONS) as [DestinationKey, (typeof DESTINATIONS)[DestinationKey]][]) {
    if (destination.matches(pathname)) return key;
  }
  return undefined;
}

// ── MCP JSON-RPC over Streamable HTTP ────────────────────────────────

interface RpcOutcome {
  status: number;
  data: any;
  sessionId?: string;
}

function parseRpcBody(text: string): any {
  if (!text) return {};
  if (text.startsWith('event:') || text.startsWith('data:') || text.includes('\ndata:')) {
    const line = text.split('\n').find((candidate) => candidate.startsWith('data:'));
    try {
      return JSON.parse(line?.slice(5).trim() ?? '{}');
    } catch {
      return {};
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function rpc(state: DoctorState, endpoint: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<RpcOutcome> {
  const res = await boundedFetch(state, endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: parseRpcBody(res.body), sessionId: res.headers.get('mcp-session-id') ?? undefined };
}

// ── The probe ───────────────────────────────────────────────────────

function summarize(checks: DoctorCheck[]): DoctorSummary {
  const summary: DoctorSummary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status] += 1;
  return summary;
}

function mediaType(value: string): string {
  return value.split(';')[0].trim().toLowerCase();
}

/**
 * Probe one site. Never throws for network problems - they become failed or
 * skipped checks and `incomplete` - only DoctorUsageError for an invalid URL
 * or options.
 */
export async function probeSite(siteUrl: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  let url: URL;
  try {
    url = new URL(siteUrl);
  } catch {
    throw new DoctorUsageError(`not a URL: ${siteUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new DoctorUsageError(`unsupported scheme: ${url.protocol}`);
  if (options.timeoutMs !== undefined && !(options.timeoutMs > 0)) throw new DoctorUsageError('timeoutMs must be positive');
  if (options.maxDurationMs !== undefined && !(options.maxDurationMs > 0)) throw new DoctorUsageError('maxDurationMs must be positive');
  const started = Date.now();
  const state: DoctorState = {
    options: {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_BYTES,
      allowCrossOrigin: options.allowCrossOrigin ?? false,
      ...options,
    },
    deadline: started + (options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS),
    origin: url.origin,
    checks: [],
    tools: [],
    incomplete: false,
  };
  const disabled = new Set(options.disabledSurfaces ?? []);

  // 1. The homepage.
  let home: Fetched | undefined;
  try {
    home = await boundedFetch(state, url.toString(), { headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' } });
    add(state, { id: 'home.reachable', title: 'Homepage is reachable', status: 'pass', observed: `HTTP ${home.status}` });
  } catch (error) {
    state.incomplete = true;
    add(state, {
      id: 'home.reachable',
      title: 'Homepage is reachable',
      status: 'fail',
      expected: 'HTTP 200 from the site URL',
      observed: describeError(error),
      remediation: 'Check the URL, the timeout (--timeout) and that the site is running.',
    });
  }
  if (home) {
    add(state, {
      id: 'home.status',
      title: 'Homepage answers 200',
      status: home.status === 200 ? 'pass' : 'fail',
      expected: '200',
      observed: String(home.status),
      ...(home.status === 200 ? {} : { remediation: 'Serve the homepage at the URL you pass to Doctor.' }),
    });
    const html = mediaType(home.contentType).includes('html');
    add(state, {
      id: 'home.content-type',
      title: 'Homepage is HTML',
      status: html ? 'pass' : 'warn',
      expected: 'text/html',
      observed: home.contentType || '(none)',
      ...(html ? {} : { remediation: 'Pass the HTML homepage URL so Doctor can read its links.' }),
    });

    // 2. Discovery: body link beats head metadata beats HTTP header beats a convention.
    const parsed = htmlLinks(home.body);
    const headerEntries = parseLinkHeader(home.headers.get('link'));
    const found = new Map<DestinationKey, FoundLink>();
    const record = (href: string, source: DiscoverySource, requiresJs = false) => {
      const key = classify(href, new URL(home!.url));
      if (!key) return;
      const existing = found.get(key);
      const rank: Record<DiscoverySource, number> = { 'body-link': 0, 'head-metadata': 1, 'http-header': 2, 'conventional-fallback': 3, 'ai-catalog': 4 };
      if (existing && !requiresJs && rank[existing.source] <= rank[source]) return;
      if (existing && requiresJs && !existing.requiresJs) return;
      found.set(key, { href, source, ...(requiresJs ? { requiresJs: true } : {}) });
    };
    for (const href of parsed.anchors) record(href, 'body-link');
    for (const href of parsed.metadata) record(href, 'head-metadata');
    for (const entry of headerEntries) record(entry.url, 'http-header');
    // Links that only exist inside client-side script are not discoverable
    // without running JS: remember them, but never as a body link.
    for (const [key, destination] of Object.entries(DESTINATIONS) as [DestinationKey, (typeof DESTINATIONS)[DestinationKey]][]) {
      if (found.has(key)) continue;
      const path = destination.conventional(url).map((candidate) => new URL(candidate).pathname).find((candidate) => parsed.scripts.includes(candidate));
      if (path) found.set(key, { href: path, source: 'head-metadata', requiresJs: true });
    }

    for (const [key, destination] of Object.entries(DESTINATIONS) as [DestinationKey, (typeof DESTINATIONS)[DestinationKey]][]) {
      const surface = SURFACE_OF[key];
      if (disabled.has(surface)) {
        add(state, { id: `discovery.${key}`, title: `Discover ${destination.title}`, status: 'skip', observed: `surface disabled (${surface})` });
        continue;
      }
      const link = found.get(key);
      if (link) {
        add(state, {
          id: `discovery.${key}`,
          title: `Discover ${destination.title}`,
          status: link.source === 'body-link' && !link.requiresJs ? 'pass' : 'warn',
          expected: 'a server-rendered <a href> on the homepage',
          observed: link.requiresJs
            ? `${link.href} appears only in a client-side script (requires JS)`
            : `${new URL(link.href, home.url)} via ${link.source}`,
          discoverySource: link.source,
          ...(link.source === 'body-link' && !link.requiresJs
            ? {}
            : { remediation: 'Add a plain <a href> in the homepage HTML; metadata alone cannot pass a body-link check.' }),
        });
        continue;
      }
      const candidates = destination.conventional(url);
      let conventional: Fetched | undefined;
      for (const candidate of candidates) {
        try {
          conventional = await boundedFetch(state, candidate, { headers: { accept: '*/*' } });
          if (conventional.status < 400) break;
        } catch {
          conventional = undefined;
        }
      }
      if (conventional && conventional.status < 400) {
        add(state, {
          id: `discovery.${key}`,
          title: `Discover ${destination.title}`,
          status: 'warn',
          expected: 'an advertised link',
          observed: `${conventional.url} answers ${conventional.status} but nothing links to it (conventional fallback)`,
          discoverySource: 'conventional-fallback',
          remediation: 'Advertise it from the homepage or the AI Catalog.',
        });
        found.set(key, { href: conventional.url, source: 'conventional-fallback' });
      } else {
        add(state, {
          id: `discovery.${key}`,
          title: `Discover ${destination.title}`,
          status: 'skip',
          expected: 'an advertised link',
          observed: 'not advertised and nothing at the conventional path',
        });
      }
    }

    // 3. Fetch every destination we have a URL for and check what it returns.
    const fetched = new Map<DestinationKey, Fetched>();
    for (const [key, link] of found) {
      const target = new URL(link.href, home.url).toString();
      try {
        const res = await boundedFetch(state, target, { headers: { accept: '*/*' } });
        fetched.set(key, res);
        // A protocol endpoint is POST-only (or auth-protected): a GET answering
        // 400/401/403/405/406 proves it exists. 404 and 5xx do not.
        const endpoint = key === 'mcp.endpoint';
        const endpointAnswer = endpoint && res.status >= 400 && res.status < 500 && res.status !== 404;
        const ok = res.status === 200 || endpointAnswer;
        add(state, {
          id: `fetch.${key}`,
          title: `${DESTINATIONS[key].title} answers`,
          status: ok ? 'pass' : 'fail',
          expected: endpoint ? 'HTTP 200, or a 4xx proving a POST-only endpoint' : 'HTTP 200',
          observed: `HTTP ${res.status} at ${res.url}${endpointAnswer ? ' (valid: POST-only or auth-protected endpoint)' : ''}`,
          ...(ok ? {} : { remediation: 'Fix the link or serve the document it points at.' }),
        });
      } catch (error) {
        add(state, {
          id: `fetch.${key}`,
          title: `${DESTINATIONS[key].title} answers`,
          status: 'fail',
          expected: 'HTTP 200',
          observed: describeError(error),
          remediation: 'Fix the link or serve the document it points at.',
        });
      }
    }

    // 4. The AI Catalog: every entry's media type must match what the URL serves.
    const mcpCardEntries: { url?: string; data?: unknown }[] = [];
    const catalog = fetched.get('ai-catalog');
    if (catalog && catalog.status === 200) {
      let document: any;
      try {
        document = JSON.parse(catalog.body);
      } catch {
        document = undefined;
      }
      const entries: any[] = Array.isArray(document?.entries) ? document.entries : [];
      add(state, {
        id: 'catalog.entries',
        title: 'AI Catalog lists entries',
        status: document && entries.length ? 'pass' : 'fail',
        expected: 'a JSON document with entries',
        observed: document ? `${entries.length} entries` : 'not JSON',
        ...(document && entries.length ? {} : { remediation: 'Serve a valid catalog at /.well-known/ai-catalog.json.' }),
      });
      for (const entry of entries) {
        if (entry?.type && mediaType(String(entry.type)) === 'application/mcp-server-card+json') {
          mcpCardEntries.push({ ...(entry.url ? { url: String(entry.url) } : {}), ...(entry.data !== undefined ? { data: entry.data } : {}) });
        }
        if (!entry?.url || !entry?.type) continue;
        const id = `catalog.entry.${String(entry.type).replace(/[^a-z0-9+.-]+/gi, '-')}`;
        try {
          const res = await boundedFetch(state, String(entry.url), { headers: { accept: '*/*' } });
          const actual = mediaType(res.contentType);
          const declared = mediaType(String(entry.type));
          const status = res.status !== 200 || actual !== declared ? 'fail' : 'pass';
          add(state, {
            id,
            title: `Catalog entry ${entry.type} matches its URL`,
            status,
            expected: `HTTP 200 with ${declared}`,
            observed: `HTTP ${res.status} with ${actual || '(none)'} at ${res.url}`,
            ...(status === 'pass' ? {} : { remediation: 'Make the response media type match the catalog entry (or correct the entry).' }),
          });
        } catch (error) {
          add(state, { id, title: `Catalog entry ${entry.type} matches its URL`, status: 'fail', observed: describeError(error) });
        }
      }
    }

    // 5. MCP: resolve advertised connection cards first (the SEP-2127
    // discovery flow is catalog -> server card -> remote), then select the
    // endpoint and handshake. A missing homepage link stays a separate
    // usability finding; it never decides whether the server can be probed.
    interface AdvertisedRemote {
      url: string;
      source: DiscoverySource;
      supportedProtocolVersions?: string[];
      transport?: string;
    }
    const advertisedRemotes: AdvertisedRemote[] = [];
    const cardProblems: string[] = [];
    const originOf = (target: string): string => {
      try {
        return new URL(target).origin;
      } catch {
        return '';
      }
    };
    const readCard = (document: any, cardUrl: string | undefined, source: DiscoverySource): void => {
      if (Array.isArray(document?.remotes)) {
        for (const remote of document.remotes) {
          if (!remote || typeof remote.url !== 'string') continue;
          const transport = typeof remote.transport === 'string' ? remote.transport : remote.transport?.type ?? remote.type;
          advertisedRemotes.push({
            url: new URL(remote.url, cardUrl ?? home!.url).toString(),
            source,
            ...(Array.isArray(remote.supportedProtocolVersions) ? { supportedProtocolVersions: remote.supportedProtocolVersions.map(String) } : {}),
            ...(transport ? { transport: String(transport) } : {}),
          });
        }
      }
      if (typeof document?.transport?.url === 'string') {
        advertisedRemotes.push({
          url: new URL(document.transport.url, cardUrl ?? home!.url).toString(),
          source,
          ...(Array.isArray(document?.supportedProtocolVersions) ? { supportedProtocolVersions: document.supportedProtocolVersions.map(String) } : {}),
          ...(document?.transport?.type ? { transport: String(document.transport.type) } : {}),
        });
      }
    };
    const mcpDisabled = disabled.has('mcp');
    if (!mcpDisabled) {
      for (const entry of mcpCardEntries) {
        if (entry.data && typeof entry.data === 'object') {
          readCard(entry.data, undefined, 'ai-catalog');
          continue;
        }
        if (!entry.url) continue;
        try {
          const res = await boundedFetch(state, entry.url, { headers: { accept: 'application/mcp-server-card+json, application/json' } });
          if (res.status !== 200) {
            cardProblems.push(`${entry.url} answers HTTP ${res.status}`);
            continue;
          }
          try {
            readCard(JSON.parse(res.body), res.url, 'ai-catalog');
          } catch {
            cardProblems.push(`${entry.url} is not JSON`);
          }
        } catch (error) {
          cardProblems.push(`${entry.url}: ${describeError(error)}`);
        }
      }
      // A homepage-linked tool card is the fallback when the catalog has none.
      const linkedCard = fetched.get('mcp.tool-card');
      if (!advertisedRemotes.length && linkedCard && linkedCard.status === 200) {
        try {
          readCard(JSON.parse(linkedCard.body), linkedCard.url, found.get('mcp.tool-card')?.source ?? 'body-link');
        } catch {
          // An unparsable card is reported by the tool-card checks.
        }
      }
    }
    const wantedEndpoint = found.has('mcp.endpoint') ? new URL(found.get('mcp.endpoint')!.href, home.url).toString() : undefined;
    const sameOriginRemotes = advertisedRemotes.filter((remote) => originOf(remote.url) === state.origin);
    const offOriginRemotes = advertisedRemotes.filter((remote) => originOf(remote.url) !== state.origin);
    // Origin restrictions: only what the site itself serves is probed, unless
    // the caller allowed cross-origin discovery.
    const eligibleRemotes = sameOriginRemotes.length ? sameOriginRemotes : state.options.allowCrossOrigin ? offOriginRemotes : [];
    const remoteBlocked = advertisedRemotes.length > 0 && eligibleRemotes.length === 0;
    const selectedRemote = eligibleRemotes.find((remote) => remote.url === wantedEndpoint) ?? eligibleRemotes[0];
    const mcpEndpoint = selectedRemote?.url ?? wantedEndpoint;
    const mcpSource: DiscoverySource | undefined = selectedRemote ? selectedRemote.source : found.get('mcp.endpoint')?.source;
    if (!mcpDisabled && selectedRemote && !found.has('mcp.endpoint')) {
      const check = state.checks.find((candidate) => candidate.id === 'discovery.mcp.endpoint');
      if (check && check.status === 'skip') {
        check.status = 'warn';
        check.discoverySource = 'ai-catalog';
        check.observed = `not linked from the homepage; the AI Catalog server card advertises ${selectedRemote.url}`;
        check.remediation = 'Add a plain <a href> to the MCP endpoint on the homepage; the catalog alone is discoverable but less usable.';
      }
    }
    // An endpoint known only from a card is probed exactly like a linked one.
    if (!mcpDisabled && mcpEndpoint && !fetched.has('mcp.endpoint')) {
      try {
        const res = await boundedFetch(state, mcpEndpoint, { headers: { accept: '*/*' } });
        const endpointAnswer = res.status >= 400 && res.status < 500 && res.status !== 404;
        add(state, {
          id: 'fetch.mcp.endpoint',
          title: `${DESTINATIONS['mcp.endpoint'].title} answers`,
          status: res.status === 200 || endpointAnswer ? 'pass' : 'fail',
          expected: 'HTTP 200, or a 4xx proving a POST-only endpoint',
          observed: `HTTP ${res.status} at ${res.url}${endpointAnswer ? ' (valid: POST-only or auth-protected endpoint)' : ''}`,
          ...(res.status === 200 || endpointAnswer ? {} : { remediation: 'Fix the advertised URL or serve the endpoint it points at.' }),
        });
      } catch (error) {
        add(state, {
          id: 'fetch.mcp.endpoint',
          title: `${DESTINATIONS['mcp.endpoint'].title} answers`,
          status: 'fail',
          expected: 'HTTP 200',
          observed: describeError(error),
          remediation: 'Fix the advertised URL or serve the endpoint it points at.',
        });
      }
    }

    // A blocked remote is a finding of its own: the card was read, but what it
    // advertises cannot be validated while origin restrictions exclude it.
    if (!mcpDisabled && remoteBlocked) {
      add(state, {
        id: 'mcp.connection-card',
        title: 'MCP connection card is consistent',
        status: 'warn',
        observed: `card advertises ${offOriginRemotes.map((remote) => remote.url).join(', ')} outside ${state.origin}; not validated without --allow-cross-origin`,
        remediation: 'Advertise a same-origin MCP URL, or pass --allow-cross-origin to probe the advertised server.',
      });
    }

    // 6. MCP handshake, tools/list, then cross-check the published documents.
    if (mcpDisabled) {
      add(state, { id: 'mcp.handshake', title: 'MCP handshake', status: 'skip', observed: 'surface disabled (mcp)' });
    } else if (remoteBlocked) {
      add(state, {
        id: 'mcp.handshake',
        title: 'MCP handshake',
        status: 'skip',
        observed: `advertised MCP server is off-origin (${offOriginRemotes.map((remote) => remote.url).join(', ')}); pass --allow-cross-origin to probe it`,
      });
    } else if (!mcpEndpoint) {
      add(state, { id: 'mcp.handshake', title: 'MCP handshake', status: 'skip', observed: 'no MCP endpoint advertised or found' });
    } else {
      const modernMeta = {
        [MCP_PROTOCOL_VERSION_META]: MCP_MODERN_VERSION,
        [MCP_CLIENT_CAPABILITIES_META]: {},
      };
      let outcome: RpcOutcome | undefined;
      let method: DoctorHandshake['method'] | undefined;
      let protocolVersion: string | undefined;
      let serverName: string | undefined;
      try {
        const discover = await rpc(
          state,
          mcpEndpoint,
          { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } },
          { 'mcp-protocol-version': MCP_MODERN_VERSION, 'mcp-method': 'server/discover' },
        );
        if (discover.status === 200 && !discover.data?.error) {
          outcome = discover;
          method = 'server/discover';
          protocolVersion = discover.data?.result?.protocolVersion ?? MCP_MODERN_VERSION;
          serverName = discover.data?.result?.serverInfo?.name;
        } else {
          const init = await rpc(state, mcpEndpoint, {
            jsonrpc: '2.0',
            id: 2,
            method: 'initialize',
            params: { protocolVersion: MCP_LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'agentgate-doctor', version: VERSION } },
          });
          if (init.status === 200 && !init.data?.error) {
            outcome = init;
            method = 'initialize';
            protocolVersion = init.data?.result?.protocolVersion;
            serverName = init.data?.result?.serverInfo?.name;
          }
        }
        add(state, {
          id: 'mcp.handshake',
          title: 'MCP handshake',
          status: outcome ? 'pass' : 'fail',
          expected: 'server/discover (modern) or initialize (legacy) succeeds',
          observed: outcome
            ? `${method} at ${mcpEndpoint} (protocol ${protocolVersion ?? 'unspecified'}${mcpSource ? `, discovered via ${mcpSource}` : ''})`
            : advertisedRemotes.length
              ? `advertised MCP server at ${mcpEndpoint} is unreachable: both server/discover and initialize failed`
              : 'both server/discover and initialize failed',
          ...(outcome ? {} : { remediation: 'Check the MCP endpoint and its auth requirements.' }),
        });
      } catch (error) {
        add(state, {
          id: 'mcp.handshake',
          title: 'MCP handshake',
          status: 'fail',
          observed: advertisedRemotes.length ? `advertised MCP server at ${mcpEndpoint} is unreachable: ${describeError(error)}` : describeError(error),
        });
      }

    // A blocked remote is a finding of its own: the card was read, but what it
    // advertises cannot be validated while origin restrictions exclude it.
    if (!mcpDisabled && remoteBlocked) {
      add(state, {
        id: 'mcp.connection-card',
        title: 'MCP connection card is consistent',
        status: 'warn',
        observed: `card advertises ${offOriginRemotes.map((remote) => remote.url).join(', ')} outside ${state.origin}; not validated without --allow-cross-origin`,
        remediation: 'Advertise a same-origin MCP URL, or pass --allow-cross-origin to probe the advertised server.',
      });
    }

      if (outcome && method) {
        state.handshake = { method, protocolVersion, serverName, session: Boolean(outcome.sessionId) };
        const modern = method === 'server/discover';
        try {
          const list = await rpc(
            state,
            mcpEndpoint,
            { jsonrpc: '2.0', id: 3, method: 'tools/list', params: modern ? { _meta: modernMeta } : {} },
            {
              ...(outcome.sessionId ? { 'mcp-session-id': outcome.sessionId } : {}),
              ...(modern ? { 'mcp-protocol-version': MCP_MODERN_VERSION, 'mcp-method': 'tools/list' } : {}),
            },
          );
          const tools: any[] = Array.isArray(list.data?.result?.tools) ? list.data.result.tools : [];
          state.tools = tools.map((tool) => String(tool.name));
          add(state, {
            id: 'mcp.tools-list',
            title: 'MCP tools/list',
            status: list.data?.error ? 'fail' : 'pass',
            expected: 'a tools list',
            observed: list.data?.error ? `error: ${list.data.error.message}` : `${tools.length} tool(s): ${state.tools.join(', ') || 'none'}`,
          });
        } catch (error) {
          add(state, { id: 'mcp.tools-list', title: 'MCP tools/list', status: 'fail', observed: describeError(error) });
        }

        // 7. The advertised documents must agree with tools/list.
        const card = fetched.get('mcp.tool-card');
        if (card && card.status === 200 && state.tools.length >= 0) {
          try {
            const document = JSON.parse(card.body);
            const cardTools: string[] = Array.isArray(document?.tools) ? document.tools.map((tool: any) => String(tool.name)) : [];
            const same = cardTools.length === state.tools.length && cardTools.every((name) => state.tools.includes(name));
            add(state, {
              id: 'mcp.tool-card-matches',
              title: 'MCP tool card matches tools/list',
              status: same ? 'pass' : 'fail',
              expected: state.tools.join(', ') || '(none)',
              observed: cardTools.join(', ') || '(none)',
              ...(same ? {} : { remediation: 'The card and tools/list must describe the same tools for the same caller.' }),
            });
          } catch {
            add(state, { id: 'mcp.tool-card-matches', title: 'MCP tool card matches tools/list', status: 'fail', observed: 'card is not JSON' });
          }
        }

        if (options.expectedTools?.length) {
          const missing = options.expectedTools.filter((name) => !state.tools.includes(name));
          add(state, {
            id: 'mcp.expected-tools',
            title: 'Expected tools are listed',
            status: missing.length ? 'fail' : 'pass',
            expected: options.expectedTools.join(', '),
            observed: missing.length ? `missing: ${missing.join(', ')}` : 'all present',
            ...(missing.length ? { remediation: 'Check auth (--header), scopes and tool visibility.' } : {}),
          });
        }

        const guide = fetched.get('guides.agents-md') ?? fetched.get('guides.agents');
        if (guide && guide.status === 200) {
          const names = guideToolNames(guide.body, mediaType(guide.contentType));
          const unknown = names.filter((name) => !state.tools.includes(name));
          add(state, {
            id: 'guide.tools-match',
            title: 'Guide lists only tools that exist',
            status: unknown.length ? 'fail' : 'pass',
            expected: 'guide tool names are a subset of tools/list',
            observed: unknown.length ? `unknown in guide: ${unknown.join(', ')}` : `${names.length} tool name(s) match`,
            ...(unknown.length ? { remediation: 'Regenerate the guide from the same anonymous view as tools/list.' } : {}),
          });
        }
      }

      // The advertised card must agree with what was selected and negotiated.
      if (remoteBlocked) {
        add(state, {
          id: 'mcp.connection-card',
          title: 'MCP connection card is consistent',
          status: 'warn',
          expected: `a remote on ${state.origin}`,
          observed: `advertised ${offOriginRemotes.map((remote) => remote.url).join(', ')} is outside ${state.origin}; not probed (pass --allow-cross-origin)`,
          remediation: 'Advertise the endpoint this site serves, or pass --allow-cross-origin when the remote is intentional.',
        });
      } else if (advertisedRemotes.length) {
        const supported = selectedRemote?.supportedProtocolVersions ?? [];
        const endpointAgrees = !selectedRemote || selectedRemote.url === mcpEndpoint;
        const versionAgrees = !protocolVersion || !supported.length || supported.includes(protocolVersion);
        const reachable = Boolean(outcome);
        const consistent = reachable && endpointAgrees && versionAgrees;
        add(state, {
          id: 'mcp.connection-card',
          title: 'MCP connection card is consistent',
          status: consistent ? 'pass' : 'fail',
          expected: `remote ${mcpEndpoint} answers; negotiated protocol among supportedProtocolVersions`,
          observed: `remote ${selectedRemote?.url ?? '(none)'}${selectedRemote?.transport ? ` (${selectedRemote.transport})` : ''}; supported ${supported.join(', ') || '(not declared)'}; negotiated ${protocolVersion ?? '(none - handshake failed)'}`,
          ...(consistent
            ? {}
            : {
                remediation: !reachable
                  ? 'The advertised remote did not answer: serve it or fix the card.'
                  : versionAgrees
                    ? 'Point the connection card remote at the MCP endpoint this site actually serves.'
                    : 'Advertise the protocol versions the server actually negotiates.',
              }),
        });
      } else if (cardProblems.length) {
        add(state, {
          id: 'mcp.connection-card',
          title: 'MCP connection card is consistent',
          status: 'fail',
          observed: cardProblems.join('; '),
          remediation: 'Serve the connection card the catalog entry points at.',
        });
      }
    }
  }

  add(state, {
    id: 'doctor.never-calls-tools',
    title: 'Doctor never calls business tools',
    status: 'pass',
    observed: '0 tools/call requests',
  });
  if (state.originViolation) {
    add(state, { id: 'network.origin-bound', title: 'Stays on the site origin', status: 'fail', observed: state.originViolation });
  }

  const summary = summarize(state.checks);
  return {
    schemaVersion: 1,
    tool: 'agentgate-doctor',
    agentgate: VERSION,
    url: url.toString(),
    origin: url.origin,
    incomplete: state.incomplete,
    ok: !state.incomplete && summary.fail === 0,
    checks: state.checks,
    summary,
    tools: { listed: state.tools, count: state.tools.length },
    ...(state.handshake ? { handshake: state.handshake } : {}),
    toolCalls: 0,
    durationMs: Date.now() - started,
  };
}

/** Tool names a guide lists in its Tools section: Markdown bullets, or `<code>` in HTML. */
function guideToolNames(body: string, contentType: string): string[] {
  const names = new Set<string>();
  if (contentType.includes('html')) {
    for (const match of body.matchAll(/<li><code>([^<\s(]+)/g)) names.add(match[1]);
    return [...names];
  }
  // Markdown: tool bullets are "- name (title): ..." or "- name: ...". The
  // Connect bullets ("- MCP server: ...") have no colon right after the name.
  for (const line of body.split('\n')) {
    const match = /^-\s+([A-Za-z0-9_.-]+)(?:\s+\([^)]*\))?:/.exec(line.trim());
    if (match) names.add(match[1]);
  }
  return [...names];
}

const MARK: Record<DoctorCheckStatus, string> = { pass: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };

/** Human-readable report, one line per check. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    `agentgate doctor ${report.url}`,
    `origin ${report.origin} - ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed, ${report.summary.skip} skipped (${report.durationMs} ms)`,
    '',
  ];
  for (const check of report.checks) {
    const bits = [
      check.observed,
      check.discoverySource ? `source: ${check.discoverySource}` : undefined,
      check.status !== 'pass' && check.expected ? `expected: ${check.expected}` : undefined,
    ].filter((bit): bit is string => Boolean(bit));
    lines.push(`${MARK[check.status]} ${check.id} - ${check.title}${bits.length ? `: ${bits.join('; ')}` : ''}`);
    if (check.status === 'fail' && check.remediation) lines.push(`     fix: ${check.remediation}`);
  }
  lines.push('');
  lines.push(
    report.incomplete
      ? 'INCOMPLETE: the site could not be probed. Nothing was changed.'
      : report.ok
        ? report.summary.warn
          ? 'OK with warnings. Warnings do not fail a run.'
          : 'All checks passed.'
        : 'FAILED: fix the checks above, then run agentgate doctor again.',
  );
  return lines.join('\n');
}
