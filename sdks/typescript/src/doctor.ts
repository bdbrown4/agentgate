import { VERSION } from './version.ts';
import { assessMcp, type DoctorAssessments, type McpEvidence } from './doctor-assessments.ts';
import { stripInert, textPointer } from './doctor-text.ts';
import { storefrontChecks, type StorefrontMarkdown } from './doctor-storefront.ts';
import { ucpProfileCheck, UCP_PROFILE_PATH } from './doctor-ucp.ts';
import { domainChecks, domainDiscovery, registryCheck } from './doctor-discovery.ts';
import { isRegistryName } from './registry-manifest.ts';
import { parseLinkHeader, type LinkEntry } from './discovery.ts';
import { compactGuidance, isRecord, readListedTools, toolCardDifferences } from './doctor-tools.ts';
import { handshakeProblem, legacyOffered, listingProblem, MCP_LEGACY_VERSION, versionList } from './doctor-protocol.ts';
import { MCP_MODERN_VERSION } from './mcp-versions.ts';
import { readWebMcpResponse } from './webmcp-response.ts';
import { A2A_AGENT_CARD_TYPE, AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE } from './surfaces/media-types.ts';

/**
 * AgentGate Doctor: probe a deployed site over HTTP and report whether its
 * agent discovery is truthful and reachable.
 *
 * Doctor is a CLIENT. It reads discovery documents (including the public
 * MCP Registry only by explicit request) and performs the MCP handshake
 * plus tools/list. It never imports the gateway or calls a business tool.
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
  /** Included since v3.5. Saved schema v1 reports may predate these assessments. */
  assessments?: DoctorAssessments;
  /** Tools the caller can list (anonymous when no credentials are sent). Names only - never arguments or results. */
  tools: { listed: string[]; count: number };
  handshake?: DoctorHandshake;
  /** MCP requests Doctor made by design: handshake + list, never a call. */
  toolCalls: 0;
  durationMs: number;
}

export type DoctorSurface = 'mcp' | 'a2a' | 'llmsTxt' | 'aiCatalog' | 'guides' | 'ucp';

export interface DoctorOptions {
  /** Sent only on ordinary requests to the initial HTTPS origin or literal HTTP loopback. */
  headers?: Record<string, string>;
  /** Check initial head links, HEAD, negotiated Markdown, documents and optional UCP discovery. Default false. */
  frontDoor?: boolean;
  /** Inspect initial product markup, a linked Markdown catalog, forms and checkout guidance. Default false. */
  storefront?: boolean;
  /** Check anonymous domain-root discovery independently of homepage links and the site's base path. Default false. */
  domainRoot?: boolean;
  /** Compare the selected endpoint with this exact server name in the official MCP Registry. Opt-in, anonymous. */
  registry?: string;
  /** Compare anonymous public document GETs with and without this HTTP(S) Origin header. */
  origin?: string;
  /** Per-request timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /** Total wall-clock budget for the whole run in milliseconds. Default 30000. */
  maxDurationMs?: number;
  /** Redirects followed per request. Default 3. */
  maxRedirects?: number;
  /** Largest response body Doctor will read. Default 512 KiB. */
  maxResponseBytes?: number;
  /** Permit discovery and redirects to other public HTTPS origins. Default false. */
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

interface Fetched {
  url: string;
  status: number;
  contentType: string;
  body: string;
  headers: Headers;
  redirected: boolean;
}

// A 405 on a guessed path is useful only when that same endpoint explicitly
// allows POST. It still needs a successful MCP handshake and tool listing.
function conventionalAnswer(key: DestinationKey, response: Fetched): boolean {
  if (response.status < 400) return true;
  if (key !== 'mcp.endpoint' || response.status !== 405 || response.redirected) return false;
  const methods = response.headers.get('allow')?.split(',') ?? [];
  return methods.some(method => method.trim().toUpperCase() === 'POST');
}

type PublishedTransport = (url: URL, init: RequestInit & { headers: Headers; signal: AbortSignal }) => Promise<Response>;

interface DoctorState {
  options: Required<Pick<DoctorOptions, 'timeoutMs' | 'maxRedirects' | 'maxResponseBytes' | 'allowCrossOrigin'>> & DoctorOptions;
  /** Epoch ms after which no new request starts (the run's total time budget). */
  deadline: number;
  origin: string;
  checks: DoctorCheck[];
  tools: string[];
  evidence: McpEvidence;
  handshake?: DoctorHandshake;
  incomplete: boolean;
  originViolation?: string;
  observer?: ContractObserver;
  publishedTransport?: PublishedTransport;
}

// Private to the baseline subpath. The normal Doctor report never retains
// contracts, header values or extra fields, and probing still takes one pass.
interface ContractObserver {
  useHeaders(target: URL, method: string): boolean;
  select(endpoint: string): void;
  redirected(): void;
  listed(tools: ReturnType<typeof readListedTools>, serverVersion: unknown, instructions: unknown, sessionId?: string): void;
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

function requestSignal(state: DoctorState) {
  const remaining = state.deadline - Date.now();
  if (remaining <= 0) throw new Error('exceeded the total time budget for this run');
  return AbortSignal.timeout(Math.min(state.options.timeoutMs, remaining));
}

/**
 * fetch with Doctor's bounds: per-request timeout, a redirect cap that stays
 * on the site's origin unless explicitly allowed, and a response size cap.
 */
async function boundedFetch(state: DoctorState, target: string, init: RequestInit = {}, anonymous = false, rpcId?: number): Promise<Fetched> {
  const origin = state.origin;
  let current = new URL(target);
  let useCallerHeaders = !anonymous;
  for (let redirects = 0; ; redirects++) {
    const signal = requestSignal(state);
    const remote = current.origin !== origin;
    if (remote && !state.options.allowCrossOrigin) {
      state.originViolation = current.origin;
      throw new Error('destination outside the site origin (use --allow-cross-origin to follow it)');
    }
    if (remote) useCallerHeaders = false;
    const withHeaders = useCallerHeaders && (!state.observer || state.observer.useHeaders(current, init.method ?? 'GET'));
    const headers = new Headers(withHeaders ? state.options.headers : undefined);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const request = { ...init, redirect: 'manual' as const, headers, signal };
    let res: Response;
    if (state.publishedTransport) {
      if (current.protocol !== 'https:' || current.username || current.password || current.search || current.hash) {
        throw new Error('Expected a public HTTPS link without credentials, a query or a fragment');
      }
      res = await state.publishedTransport(current, request);
    } else if (remote) {
      // Socket-bound validation covers literal IPs and every DNS answer. Never
      // fall back to unrestricted fetch when the Node transport is unavailable.
      const { publicHttpsRequest, PublicDestinationError } = await import('./public-https.ts');
      try {
        res = await publicHttpsRequest(current, request);
      } catch (error) {
        if (error instanceof PublicDestinationError) state.originViolation = current.origin;
        throw error;
      }
    } else res = await fetch(current, request);
    const location = res.headers.get('location');
    if (location && res.status >= 300 && res.status < 400 && init.redirect !== 'manual') {
      await res.body?.cancel();
      if (state.observer && init.method === 'POST') {
        state.observer.redirected();
        throw new Error('MCP redirects are disabled for baseline review');
      }
      const next = new URL(location, current);
      if (next.origin !== current.origin && headers.has('mcp-session-id')) {
        throw new Error('refusing to redirect an MCP session to another origin');
      }
      if (next.origin !== origin && !state.options.allowCrossOrigin) {
        state.originViolation = `${next.origin} (from ${current})`;
        throw new Error(`redirect leaves ${origin}: ${next.origin}`);
      }
      if (redirects >= state.options.maxRedirects) throw new Error(`more than ${state.options.maxRedirects} redirects`);
      current = next;
      continue;
    }
    // An SSE stream may remain open after our response. Count the entire
    // stream against the same budget and cancel at the matching JSON-RPC ID.
    const stream = rpcId !== undefined && res.status === 200 && mediaType(res.headers.get('content-type') ?? '') === 'text/event-stream';
    return {
      url: current.toString(),
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      headers: res.headers,
      body: stream ? JSON.stringify(await readWebMcpResponse(res, rpcId, signal, state.options.maxResponseBytes))
        : await readCapped(res, state.options.maxResponseBytes),
      redirected: redirects > 0,
    };
  }
}

// Explicit permission for one anonymous GET at a fixed public origin. Site
// headers, redirects and --allow-cross-origin never enter this request.
async function checkRegistry(state: DoctorState, name: string, endpoint?: string) {
  const url = 'https://registry.modelcontextprotocol.io/v0.1/servers/' + encodeURIComponent(name) + '/versions/latest';
  try {
    const { getPublicHttps } = await import('./public-https.ts');
    const response = await getPublicHttps(url, requestSignal(state));
    const json = mediaType(response.headers.get('content-type') ?? '') === 'application/json';
    if (response.status !== 200 || !json) {
      await response.body?.cancel();
      return registryCheck(name, endpoint, undefined, response.status === 200 ? 'unexpected media type' : 'HTTP ' + response.status);
    }
    const body = await readCapped(response, state.options.maxResponseBytes);
    let document: unknown;
    try {
      document = JSON.parse(body);
    } catch {
      return registryCheck(name, endpoint, undefined, 'invalid JSON');
    }
    return registryCheck(name, endpoint, document);
  } catch (error) {
    return registryCheck(name, endpoint, undefined, describeError(error));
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

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : undefined;
}

function htmlLinks(html: string, inspectHead: boolean) {
  const anchors: string[] = [];
  const mcpLinks: string[] = [];
  const scripts: string[] = [];
  const visible = stripInert(html, scripts);
  const metadata: string[] = [];
  for (const tag of visible.match(/<(?:a|link)\b[^<>]*>/gi) ?? []) {
    const href = attr(tag, 'href');
    if (!href) continue;
    (/^<a\b/i.test(tag) ? anchors : metadata).push(href);
    if (attr(tag, 'rel')?.toLowerCase().split(/\s+/).includes('mcp')) mcpLinks.push(href);
  }
  return { anchors, metadata, mcpLinks, scripts, head: inspectHead ? initialLinks(visible) : [] };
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
  if (!copy.pathname.endsWith('/')) copy.pathname = copy.pathname.slice(0, copy.pathname.lastIndexOf('/') + 1);
  return copy;
}

function linkPath(url: URL): string {
  const path = url.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

function classify(url: URL, base: URL): DestinationKey | undefined {
  if (url.origin !== base.origin) return undefined;
  const pathname = linkPath(url);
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

function successfulRpc({ status, data }: RpcOutcome, id: number): boolean {
  return status === 200 && data?.jsonrpc === '2.0' && data.id === id && !('method' in data) && !('error' in data) && isRecord(data.result);
}

async function rpc(state: DoctorState, endpoint: string, body: {
  jsonrpc: '2.0'; id?: number; method: 'server/discover' | 'initialize' | 'notifications/initialized' | 'tools/list'; params: object;
}, extraHeaders: Record<string, string> = {}): Promise<RpcOutcome> {
  const res = await boundedFetch(state, endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify(body),
  }, false, body.id);
  if (res.status === 401 || res.status === 403) state.evidence.denied = res.status;
  let data: unknown;
  if (body.id !== undefined && ['application/json', 'text/event-stream'].includes(mediaType(res.contentType))) {
    try { data = JSON.parse(res.body); } catch { /* An empty or invalid envelope cannot satisfy successfulRpc. */ }
  }
  const sessionId = res.headers.get('mcp-session-id') ?? undefined;
  if (sessionId && new URL(res.url).origin !== new URL(endpoint).origin) {
    throw new Error('refusing to transfer an MCP session across origins');
  }
  return { status: res.status, data, sessionId };
}

// Never compare a card to an empty fallback or a partial first page.
async function listTools(state: DoctorState, endpoint: string, params: object, headers: Record<string, string>) {
  const tools: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const id = 3 + page;
    const list = await rpc(state, endpoint, {
      jsonrpc: '2.0', id, method: 'tools/list', params: { ...params, cursor },
    }, headers);
    if (list.status !== 200) throw new Error('tools/list returned HTTP ' + list.status);
    if (!successfulRpc(list, id)) {
      const code = list.data?.error?.code;
      throw new Error(typeof code === 'number' ? 'tools/list RPC error ' + code : 'invalid tools/list JSON-RPC response');
    }
    const problem = listingProblem(list.data.result, headers['mcp-protocol-version'] === MCP_MODERN_VERSION, tools.length);
    if (problem) throw new Error(problem);
    const { tools: entries, nextCursor } = list.data.result;
    for (const entry of entries) tools.push(entry);
    if (nextCursor === undefined) return readListedTools(tools, headers['mcp-protocol-version'] === MCP_MODERN_VERSION);
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 4096 || cursors.has(nextCursor)) {
      throw new Error('invalid or repeated tools/list nextCursor');
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error('tools/list exceeds 20 pages');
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

function browserOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
      return url.origin;
    }
  } catch { /* report a usage error without including caller input */ }
  throw new DoctorUsageError('--origin needs an HTTP(S) origin without credentials, path, query or fragment');
}

type DocumentKey = Exclude<DestinationKey, 'mcp.endpoint'> | 'mcp.connection-card';
const documentTypes: Record<DocumentKey, string> = {
  'guides.agents': 'text/html',
  'guides.agents-md': 'text/markdown',
  'llms-txt': 'text/markdown',
  'ai-catalog': AI_CATALOG_TYPE,
  'mcp.tool-card': MCP_SERVER_CARD_TYPE,
  'mcp.connection-card': MCP_SERVER_CARD_TYPE,
  'a2a.agent-card': A2A_AGENT_CARD_TYPE,
};

function documentType(key: DocumentKey, url: string) {
  return key === 'a2a.agent-card' && new URL(url).pathname.endsWith('/agent.json') ? 'application/json' : documentTypes[key];
}

// Diagnostics describe the failing property without copying response bodies into reports.
function documentProblem(response: Fetched, key: DocumentKey): string | undefined {
  if (response.status !== 200) return 'unexpected status';
  const body = response.body.trim();
  if (!body) return 'empty body';
  const type = mediaType(response.contentType);
  if (type !== documentType(key, response.url)) return 'wrong media type';
  if (type === 'text/html') {
    const text = stripInert(body, undefined, true).replace(/<[^<>]*>/g, ' ').trim();
    return !text || /^(?:40[134]|5\d\d|access denied|forbidden|not found|internal server error)\b/i.test(text)
      ? 'empty or error page' : undefined;
  }
  if (type === 'text/markdown') {
    const content = stripInert(body).trim();
    if (!content || /^(?:<!doctype\s+html|<(?:html|head|title|body|form)\b)/i.test(content)) return 'empty or HTML page';
    return undefined;
  }
  try {
    const data = JSON.parse(body);
    if (key === 'ai-catalog' && (!Array.isArray(data?.entries) || !data.entries.length)) return 'missing catalog entries';
    if (key === 'mcp.tool-card' && !Array.isArray(data?.tools)) return 'missing tools array';
    if (key === 'a2a.agent-card' && (!data?.name || !Array.isArray(data.skills))) return 'missing name or skills';
    if (key === 'mcp.connection-card') {
      const remotes = Array.isArray(data?.remotes) ? data.remotes : [];
      if (![...remotes, data?.transport].some((remote) => typeof remote?.url === 'string' && remote.url.trim())) return 'missing connection URL';
    }
  } catch {
    return 'malformed JSON';
  }
}

function describeResponse(response: Fetched, problem?: string): string {
  return 'HTTP ' + response.status + ' ' + (mediaType(response.contentType) || '(no type)') + (problem ? ' (' + problem + ')' : '');
}

interface DocumentProbe {
  key: DocumentKey;
  target: string;
  response?: Fetched;
}

async function checkDocuments(state: DoctorState, documents: DocumentProbe[], origin?: string) {
  const seen = new Map<DocumentKey, number>();
  for (const { key, target, response } of documents) {
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    const id = index ? key + '.' + (index + 1) : key;
    const type = documentType(key, response?.url ?? target);
    if (state.options.frontDoor) {
      const problem = response ? documentProblem(response, key) : 'unavailable';
      add(state, {
        id: 'front-door.document.' + id,
        title: 'Check ' + key + ' document',
        status: problem ? 'fail' : 'pass',
        expected: 'HTTP 200 with nonempty ' + type + ' content',
        observed: response ? describeResponse(response, problem) : 'document unavailable',
        ...(problem && { remediation: 'Serve the requested document with the advertised type and content, including on direct GETs.' }),
      });
    }

    // Only public machine-readable documents. The caller's tool card, HTML,
    // protocol endpoints and arbitrary catalog entries are outside this check.
    if (!origin || key === 'mcp.tool-card' || key === 'guides.agents' || DESTINATIONS['mcp.tool-card'].matches(new URL(target).pathname)) continue;
    let ok = false;
    const result: string[] = [];
    try {
      const plain = await boundedFetch(state, target, { headers: { accept: '*/*' } }, true);
      const before = documentProblem(plain, key);
      result.push('without Origin: ' + describeResponse(plain, before));
      const browser = await boundedFetch(state, target, { headers: { accept: '*/*', origin } }, true);
      const after = documentProblem(browser, key);
      const allow = browser.headers.get('access-control-allow-origin');
      const readable = new URL(browser.url).origin === origin || allow === '*' || allow === origin;
      result.push('with Origin: ' + describeResponse(browser, after) + (readable ? '' : ' (missing or mismatched Access-Control-Allow-Origin)'));
      const same = plain.body === browser.body && plain.url === browser.url;
      if (!same) result.push('document or final URL changed');
      ok = !before && !after && readable && same;
    } catch (error) {
      result.push(describeError(error));
    }
    add(state, {
      id: 'origin.' + id, title: 'Anonymous browser access to ' + key,
      status: ok ? 'pass' : 'fail',
      expected: 'same public ' + type + ' document, HTTP 200 with and without Origin, readable from ' + origin,
      observed: result.join(', '),
      ...(!ok && { remediation: 'Check the public route and CDN Origin rules. Permit anonymous reads for this document only if intended.' }),
    });
  }
}

const relSurface: Record<string, DoctorSurface> = {
  'ai-catalog': 'aiCatalog', 'llms-txt': 'llmsTxt', 'service-doc': 'guides', mcp: 'mcp', a2a: 'a2a',
};

function pageLinks(entries: LinkEntry[], base: string, disabled: Set<DoctorSurface>) {
  const links = new Set<string>();
  for (const { rel, type, url } of entries) {
    const mime = mediaType(type ?? '');
    for (const name of new Set(rel.toLowerCase().split(/\s+/))) {
      if (name === 'alternate' ? mime !== 'text/markdown' : !Object.hasOwn(relSurface, name) || disabled.has(relSurface[name])) continue;
      try {
        links.add([name, mime, new URL(url, base).href].join(' '));
      } catch { /* a malformed link cannot match a required destination */ }
    }
  }
  return links;
}

const varies = (res: Fetched) => /(?:^|,)\s*(?:accept|\*)\s*(?:,|$)/i.test(res.headers.get('vary') ?? '');

function initialLinks(visible: string): LinkEntry[] {
  const start = /<head\b[^<>]*>/i.exec(visible);
  if (!start) return [];
  const rest = visible.slice(start.index + start[0].length);
  const end = rest.search(/<\/head\s*>/i);
  if (end < 0) return [];
  return [...rest.slice(0, end).matchAll(/<link\b[^<>]*>/gi)].flatMap(([tag]) => {
    const url = attr(tag, 'href');
    const rel = attr(tag, 'rel');
    return url && rel ? [{ url, rel, type: attr(tag, 'type') }] : [];
  });
}

/** A public route can be rewritten, e.g. /shop/guide.md instead of /agents.md. */
function discoveryRoute(link: LinkEntry): DestinationKey | undefined {
  const rels = link.rel.toLowerCase().split(/\s+/);
  if (rels.includes('mcp')) return 'mcp.endpoint';
  if (rels.includes('ai-catalog')) return 'ai-catalog';
  if (rels.includes('llms-txt')) return 'llms-txt';
  if (rels.includes('service-doc')) {
    const type = mediaType(link.type ?? '');
    if (type === 'text/markdown') return 'guides.agents-md';
    if (type === 'text/html') return 'guides.agents';
  }
}

function advertisesMcp(entries: LinkEntry[], base: URL, endpoint: URL) {
  return entries.some(link => discoveryRoute(link) === 'mcp.endpoint'
    && URL.canParse(link.url, base) && new URL(link.url, base).href === endpoint.href);
}

async function checkFrontDoor(state: DoctorState, home: Fetched, links: LinkEntry[],
  found: Map<DestinationKey, FoundLink>, disabled: Set<DoctorSurface>, endpoint?: URL) {
  const html = pageLinks(links, home.url, disabled);
  const expected = new Set(html);
  for (const [key, rel] of [
    ['llms-txt', 'llms-txt'], ['ai-catalog', 'ai-catalog'], ['guides.agents', 'service-doc'],
    ['guides.agents-md', 'service-doc'], ['mcp.endpoint', 'mcp'],
  ] as const) {
    const link = found.get(key);
    if (!link || link.source === 'conventional-fallback' || link.requiresJs) continue;
    expected.add([rel, key === 'mcp.endpoint' ? '' : documentTypes[key], new URL(link.href, home.url).href].join(' '));
  }
  const issues: string[] = [];
  const alternates = [...html].filter((value) => value.startsWith('alternate text/markdown '));
  if (!alternates.length) issues.push('no Markdown alternate in <head>');
  if (alternates.length > 1) issues.push('multiple Markdown alternates in <head>');
  if (mediaType(home.contentType) !== 'text/html') issues.push('GET ' + describeResponse(home));
  const compare = (source: string, links: Set<string>) => {
    const missing = [...expected].filter((link) => !links.has(link));
    const extra = [...links].filter((link) => !expected.has(link));
    const mismatches = new Set([...missing, ...extra].map((link) => link.split(' ')[0]));
    if (mismatches.size) issues.push(source + ' missing or mismatched: ' + [...mismatches].join(', '));
  };
  compare('HTML', html);
  compare('GET Link', pageLinks(parseLinkHeader(home.headers.get('link')), home.url, disabled));
  try {
    const head = await boundedFetch(state, home.url, { method: 'HEAD', headers: { accept: 'text/html' } });
    if (head.status !== 200 || mediaType(head.contentType) !== 'text/html') issues.push('HEAD ' + describeResponse(head));
    compare('HEAD Link', pageLinks(parseLinkHeader(head.headers.get('link')), home.url, disabled));
    if (!varies(home) || !varies(head)) issues.push('HTML GET or HEAD missing Vary: Accept');
  } catch (error) {
    issues.push('HEAD ' + describeError(error));
  }
  add(state, {
    id: 'front-door.links', title: 'Initial HTML and HTTP discovery agree', status: issues.length ? 'fail' : 'pass',
    expected: 'Matching discovery links and page Markdown alternate in <head>, GET and HEAD, varying by Accept',
    observed: issues.join('; ') || html.size + ' matching links',
    ...(issues.length && { remediation: 'Emit agentHeadTags and agentDiscoveryHeaders from the same page settings before streaming HTML.' }),
  });

  let md: Fetched | undefined;
  let head: Fetched | undefined;
  const results: string[] = [];
  const headers = { accept: 'text/markdown' };
  try {
    md = await boundedFetch(state, home.url, { headers });
    results.push('GET ' + describeResponse(md, documentProblem(md, 'guides.agents-md')));
    head = await boundedFetch(state, home.url, { method: 'HEAD', headers });
    results.push('HEAD ' + describeResponse(head));
  } catch (error) {
    results.push(describeError(error));
  }
  // The text of a valid GET is still useful if HEAD or cache negotiation fails.
  if (endpoint) state.evidence.markdown = md && !documentProblem(md, 'guides.agents-md')
    ? textPointer(md.body, 'markdown', endpoint, new URL(md.url)) : 'unavailable';
  if (md && head && (!varies(md) || !varies(head))) results.push('missing Vary: Accept');
  const ok = md && head && !documentProblem(md, 'guides.agents-md') && head.status === 200 &&
    mediaType(head.contentType) === 'text/markdown' && varies(md) && varies(head);
  add(state, {
    id: 'front-door.markdown', title: 'Homepage negotiates Markdown', status: ok ? 'pass' : 'fail',
    expected: 'GET and HEAD return HTTP 200 text/markdown with Vary: Accept and a nonempty GET body',
    observed: results.join(', '),
    ...(!ok && { remediation: 'Handle Accept: text/markdown for public GET and HEAD and vary both representations by Accept.' }),
  });
  if (!ok || !md || !head) return md;
  const tokens = md.headers.get('x-markdown-tokens');
  const headTokens = head.headers.get('x-markdown-tokens');
  const valid = !!tokens && /^[1-9]\d*$/.test(tokens) && Number.isSafeInteger(Number(tokens)) && tokens === headTokens;
  add(state, {
    id: 'front-door.tokens', title: 'Markdown token estimate', status: valid ? 'pass' : tokens === null && headTokens === null ? 'warn' : 'fail',
    expected: 'Matching positive integer X-Markdown-Tokens on Markdown GET and HEAD',
    observed: 'GET ' + (tokens ?? 'missing') + ', HEAD ' + (headTokens ?? 'missing'),
    ...(!valid && { remediation: 'Estimate tokens from the final Markdown and use the same headers on HEAD.' }),
  });
  return md;
}

// Only follow an explicitly advertised document. Never guess an action URL,
// submit a form or fetch product images, product links or JSON-LD contexts.
async function storefrontMarkdown(state: DoctorState, home: Fetched, links: LinkEntry[],
  negotiated?: Fetched): Promise<StorefrontMarkdown | undefined> {
  const alternate = links.find(link => link.rel.toLowerCase().split(/\s+/).includes('alternate') &&
    mediaType(link.type ?? '') === 'text/markdown');
  if (!alternate) return;
  try {
    const target = new URL(alternate.url, home.url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      return { problem: 'invalid Markdown URL' };
    }
    target.hash = '';
    const md = negotiated && target.href === home.url && !state.options.headers ? negotiated :
      await boundedFetch(state, target.href, { headers: { accept: 'text/markdown' } }, true);
    const problem = documentProblem(md, 'guides.agents-md');
    return problem ? { problem } : { body: md.body };
  } catch {
    return { problem: 'could not retrieve the advertised Markdown catalog' };
  }
}

/**
 * Probe one site. Never throws for network problems - they become failed or
 * skipped checks and `incomplete` - only DoctorUsageError for an invalid URL
 * or options.
 */
export async function probeSite(siteUrl: string, options: DoctorOptions = {}): Promise<DoctorReport & { assessments: DoctorAssessments }> {
  return probeSiteWithContract(siteUrl, options);
}

/** @internal Only the baseline collector supplies an observer. */
export async function probeSiteWithContract(siteUrl: string, options: DoctorOptions, observer?: ContractObserver): Promise<DoctorReport & { assessments: DoctorAssessments }> {
  return runDoctor(siteUrl, options, observer);
}

/** @internal Hosted compatibility check for an authorized public page. Only
 * follow published links. The service enforces public destinations and its
 * aggregate budget in the required per-run transport, including request one. */
export async function probePublishedSite(siteUrl: string, transport: PublishedTransport): Promise<DoctorReport & { assessments: DoctorAssessments }> {
  if (typeof transport !== 'function') throw new DoctorUsageError('A published-site transport is required');
  return runDoctor(siteUrl, {
    frontDoor: true, disabledSurfaces: ['a2a', 'guides'],
    maxDurationMs: 11_000, timeoutMs: 3_000, maxResponseBytes: DEFAULT_MAX_BYTES, maxRedirects: 0,
  }, undefined, transport);
}

async function runDoctor(siteUrl: string, options: DoctorOptions, observer?: ContractObserver,
  publishedTransport?: PublishedTransport): Promise<DoctorReport & { assessments: DoctorAssessments }> {
  let url: URL;
  try {
    url = new URL(siteUrl);
  } catch {
    throw new DoctorUsageError('not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new DoctorUsageError(`unsupported scheme: ${url.protocol}`);
  if (url.username || url.password) throw new DoctorUsageError('use a site URL without credentials');
  if (options.headers && Object.keys(options.headers).length && url.protocol !== 'https:' &&
      url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') {
    throw new DoctorUsageError('site headers require HTTPS or a literal loopback address');
  }
  if (options.timeoutMs !== undefined && !(options.timeoutMs > 0)) throw new DoctorUsageError('timeoutMs must be positive');
  if (options.maxDurationMs !== undefined && !(options.maxDurationMs > 0)) throw new DoctorUsageError('maxDurationMs must be positive');
  if (options.registry !== undefined && !isRegistryName(options.registry)) {
    throw new DoctorUsageError('--registry needs an exact MCP server name such as com.example/storefront');
  }
  const origin = options.origin === undefined ? undefined : browserOrigin(options.origin);
  const started = Date.now();
  const state: DoctorState = {
    observer,
    publishedTransport,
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
    evidence: { hasEndpoint: false, signals: [], html: 'skip', markdown: 'skip', llmsTxt: 'skip' },
    incomplete: false,
  };
  const disabled = new Set(options.disabledSurfaces ?? []);
  const documents: DocumentProbe[] = [];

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
  const pageType = mediaType(home?.contentType ?? '');
  const html = publishedTransport ? ['text/html', 'application/xhtml+xml'].includes(pageType) : pageType.includes('html');
  if (home) {
    add(state, {
      id: 'home.status',
      title: 'Homepage answers 200',
      status: home.status === 200 ? 'pass' : 'fail',
      expected: '200',
      observed: String(home.status),
      ...(home.status === 200 ? {} : { remediation: 'Serve the homepage at the URL you pass to Doctor.' }),
    });
    add(state, {
      id: 'home.content-type',
      title: 'Homepage is HTML',
      status: html ? 'pass' : 'warn',
      expected: 'text/html',
      observed: home.contentType || '(none)',
      ...(html ? {} : { remediation: 'Pass the HTML homepage URL so Doctor can read its links.' }),
    });
    if (publishedTransport && (home.status !== 200 || !html)) state.incomplete = true;
  }
  if (home && !state.incomplete) {
    // 2. Discovery: body link beats head metadata beats HTTP header beats a convention.
    const parsed = htmlLinks(home.body, html);
    const headerEntries = parseLinkHeader(home.headers.get('link'));
    const pageUrl = new URL(home.url);
    const ucpTarget = new URL(UCP_PROFILE_PATH, state.origin).href;
    // Preserve a homepage-only check when every document surface is disabled.
    const checkUcp = options.frontDoor && !publishedTransport && !disabled.has('ucp') &&
      Object.values(SURFACE_OF).some(surface => !disabled.has(surface));
    let ucpAdvertised = false;
    const routes = new Map<string, DestinationKey>();
    let externalEndpoint: string | undefined;
    for (const link of [...parsed.head, ...headerEntries]) {
      const key = discoveryRoute(link);
      if (!key || !URL.canParse(link.url, pageUrl)) continue;
      if (!options.frontDoor && !origin && key !== 'mcp.endpoint' && key !== 'ai-catalog') continue;
      const destination = new URL(link.url, pageUrl);
      if (destination.origin === pageUrl.origin) routes.set(destination.href, key);
      else if (publishedTransport && key === 'mcp.endpoint') externalEndpoint ??= destination.href;
    }
    const found = new Map<DestinationKey, FoundLink>();
    const pageEndpoint = new URL('mcp', directory(pageUrl)).pathname;
    // The local CLI also reads explicit relations on anchors and outside a
    // head element. Preserve the narrower hosted Doctor transport contract.
    if (!publishedTransport) for (const href of parsed.mcpLinks) {
      if (!URL.canParse(href, pageUrl)) continue;
      const destination = new URL(href, pageUrl);
      if (destination.origin === pageUrl.origin) routes.set(destination.href, 'mcp.endpoint');
    }
    const rank: Record<DiscoverySource, number> = { 'body-link': 0, 'head-metadata': 1, 'http-header': 2, 'conventional-fallback': 3, 'ai-catalog': 4 };
    let bestEndpointRank = 3;
    const record = (href: string, source: DiscoverySource) => {
      if (!URL.canParse(href, pageUrl)) return;
      const resolved = new URL(href, pageUrl);
      if (resolved.pathname === UCP_PROFILE_PATH) {
        if (resolved.href === ucpTarget) ucpAdvertised = true;
        return;
      }
      const route = routes.get(resolved.href);
      const key = publishedTransport || route === 'mcp.endpoint'
        ? route ?? classify(resolved, pageUrl) : classify(resolved, pageUrl) ?? route;
      if (!key) return;
      const existing = found.get(key);
      // An explicit endpoint beats a suffix guess. For plain links prefer
      // the conventional path, but keep a sole /api/mcp discoverable.
      const lowerPriority = existing && rank[existing.source] <= rank[source];
      if (key === 'mcp.endpoint') {
        const path = publishedTransport ? resolved.pathname.replace(/\/$/, '') : linkPath(resolved);
        const conventional = path === '/mcp' || path === pageEndpoint;
        // The hosted transport only trusts custom endpoints via metadata.
        if (publishedTransport && !route && (source !== 'body-link' || !conventional)) return;
        const order = route ? 0 : conventional ? 1 : 2;
        if (order > bestEndpointRank || (order === bestEndpointRank && lowerPriority)) return;
        bestEndpointRank = order;
      } else if (lowerPriority) return;
      found.set(key, { href, source });
    };
    for (const href of parsed.anchors) record(href, 'body-link');
    for (const href of parsed.metadata) record(href, 'head-metadata');
    for (const entry of headerEntries) record(entry.url, 'http-header');
    // Links that only exist inside client-side script are not discoverable
    // without running JS: remember them, but never as a body link.
    for (const [key, destination] of Object.entries(DESTINATIONS) as [DestinationKey, (typeof DESTINATIONS)[DestinationKey]][]) {
      if (publishedTransport || found.has(key)) continue;
      const path = destination.conventional(url).map((candidate) => new URL(candidate).pathname).find((candidate) => parsed.scripts.some(s => s.includes(candidate)));
      if (path) found.set(key, { href: path, source: 'head-metadata', requiresJs: true });
    }

    for (const [key, destination] of Object.entries(DESTINATIONS) as [DestinationKey, (typeof DESTINATIONS)[DestinationKey]][]) {
      const surface = SURFACE_OF[key];
      if (disabled.has(surface)) {
        found.delete(key);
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
      if (publishedTransport) {
        add(state, {
          id: `discovery.${key}`, title: `Discover ${destination.title}`,
          status: 'skip', observed: 'not advertised on the submitted page',
        });
        continue;
      }
      const candidates = destination.conventional(url);
      let conventional: Fetched | undefined;
      for (const candidate of candidates) {
        try {
          conventional = await boundedFetch(state, candidate, { headers: { accept: '*/*' } });
          if (conventionalAnswer(key, conventional)) break;
        } catch {
          conventional = undefined;
        }
      }
      if (conventional && conventionalAnswer(key, conventional)) {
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
        const wrongGuideType = key === 'guides.agents' && res.status === 200 &&
          !['text/html', 'application/xhtml+xml'].includes(mediaType(res.contentType));
        const ok = (res.status === 200 && !wrongGuideType) || endpointAnswer;
        add(state, {
          id: `fetch.${key}`,
          title: `${DESTINATIONS[key].title} answers`,
          status: ok ? 'pass' : 'fail',
          expected: endpoint ? 'HTTP 200, or a 4xx proving a POST-only endpoint' : key === 'guides.agents' ? 'HTTP 200 with HTML' : 'HTTP 200',
          observed: wrongGuideType ? describeResponse(res, 'wrong guide media type')
            : `HTTP ${res.status} at ${res.url}${endpointAnswer ? ' (valid: POST-only or auth-protected endpoint)' : ''}`,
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
      if (key !== 'mcp.endpoint') documents.push({ key, target, response: fetched.get(key) });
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
        if (!entry?.type) continue;
        // Hosted Doctor reads connection cards once in the resolution step
        // below. A catalog is not permission to crawl unrelated entries.
        if (publishedTransport) {
          if (mcpCardEntries.length >= 8) break;
          if (typeof entry.type !== 'string' || mediaType(entry.type) !== MCP_SERVER_CARD_TYPE) continue;
          if (entry.data !== undefined) mcpCardEntries.push({ data: entry.data });
          else if (typeof entry.url === 'string' && entry.url && URL.canParse(entry.url, catalog.url)) {
            mcpCardEntries.push({ url: new URL(entry.url, catalog.url).href });
          }
          continue;
        }
        const declared = mediaType(String(entry.type));
        const href = entry.url ? String(entry.url) : '';
        const resolved = href && URL.canParse(href, catalog.url) ? new URL(href, catalog.url) : undefined;
        const route = resolved ? classify(resolved, new URL(catalog.url)) : undefined;
        if (route && disabled.has(SURFACE_OF[route])) continue;
        if (declared === A2A_AGENT_CARD_TYPE && disabled.has('a2a')) continue;
        const connectionCard = declared === MCP_SERVER_CARD_TYPE;
        const target = resolved?.href ?? href;
        if (resolved?.pathname === UCP_PROFILE_PATH) {
          // A profile is always read anonymously at this site's root, even
          // when the catalog points elsewhere or the user supplied headers.
          if (target === ucpTarget) ucpAdvertised = true;
          continue;
        }
        if (connectionCard) {
          if (disabled.has('mcp')) continue;
          mcpCardEntries.push({ ...(target ? { url: target } : {}), ...(entry.data !== undefined ? { data: entry.data } : {}) });
        }
        if (!target) continue;
        const id = `catalog.entry.${String(entry.type).replace(/[^a-z0-9+.-]+/gi, '-')}`;
        try {
          const res = await boundedFetch(state, target, { headers: { accept: '*/*' } });
          if (connectionCard) documents.push({ key: 'mcp.connection-card', target, response: res });
          else if (declared === A2A_AGENT_CARD_TYPE && !documents.some((doc) => doc.target === target)) {
            documents.push({ key: 'a2a.agent-card', target, response: res });
          }
          const actual = mediaType(res.contentType);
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
      supportedProtocolVersions?: unknown;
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
        const remotes = publishedTransport ? document.remotes.slice(0, 8) : document.remotes;
        for (const remote of remotes) {
          if (!remote || typeof remote.url !== 'string') continue;
          const transport = typeof remote.transport === 'string' ? remote.transport : remote.transport?.type ?? remote.type;
          advertisedRemotes.push({
            url: new URL(remote.url, cardUrl ?? home!.url).toString(),
            source,
            supportedProtocolVersions: remote.supportedProtocolVersions,
            ...(transport ? { transport: String(transport) } : {}),
          });
        }
        if (publishedTransport && document.remotes.length >= 8) return;
      }
      if (typeof document?.transport?.url === 'string') {
        advertisedRemotes.push({
          url: new URL(document.transport.url, cardUrl ?? home!.url).toString(),
          source,
          supportedProtocolVersions: document.supportedProtocolVersions,
          ...(document?.transport?.type ? { transport: String(document.transport.type) } : {}),
        });
      }
    };
    const mcpDisabled = disabled.has('mcp');
    if (!mcpDisabled) {
      const seenCards = new Set<string>();
      const linkedCard = fetched.get('mcp.tool-card');
      for (const entry of mcpCardEntries) {
        if (entry.data && typeof entry.data === 'object') {
          try {
            readCard(entry.data, undefined, 'ai-catalog');
          } catch {
            cardProblems.push('inline card contains an invalid remote URL');
          }
          continue;
        }
        if (!entry.url) continue;
        if (publishedTransport) {
          if (seenCards.has(entry.url)) continue;
          seenCards.add(entry.url);
        }
        try {
          const res = publishedTransport && linkedCard?.url === entry.url ? linkedCard :
            await boundedFetch(state, entry.url, { headers: { accept: 'application/mcp-server-card+json, application/json' } });
          if (publishedTransport) documents.push({ key: 'mcp.connection-card', target: entry.url, response: res });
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
      if (!advertisedRemotes.length && linkedCard && linkedCard.status === 200) {
        try {
          readCard(JSON.parse(linkedCard.body), linkedCard.url, found.get('mcp.tool-card')?.source ?? 'body-link');
        } catch {
          // An unparsable card is reported by the tool-card checks.
        }
      }
    }
    const wantedEndpoint = found.has('mcp.endpoint') ? new URL(found.get('mcp.endpoint')!.href, home.url).toString() : undefined;
    const root = options.domainRoot && !mcpDisabled
      ? await domainDiscovery(state.origin, !disabled.has('aiCatalog'), (target, accept) =>
        boundedFetch(state, target, { headers: { accept } }, true))
      : undefined;
    // A domain-only route is a last resort. It must never replace an endpoint
    // selected by normal discovery, which is the independent comparison target.
    const rootOnly = root && !wantedEndpoint && !advertisedRemotes.length;
    if (rootOnly) {
      for (const url of root.catalog.remotes) advertisedRemotes.push({ url, source: 'ai-catalog' });
      for (const url of root.alias.remotes) advertisedRemotes.push({ url, source: 'conventional-fallback' });
    }
    const sameOriginRemotes = advertisedRemotes.filter((remote) => originOf(remote.url) === state.origin);
    const offOriginRemotes = advertisedRemotes.filter((remote) => originOf(remote.url) !== state.origin);
    // Origin restrictions: only what the site itself serves is probed, unless
    // the caller allowed cross-origin discovery.
    const eligibleRemotes = sameOriginRemotes.length ? sameOriginRemotes : state.options.allowCrossOrigin ? offOriginRemotes : [];
    const cardBlocked = advertisedRemotes.length > 0 && eligibleRemotes.length === 0;
    const remoteBlocked = cardBlocked || (!wantedEndpoint && !advertisedRemotes.length && !!externalEndpoint);
    const selectedRemote = eligibleRemotes.find((remote) => remote.url === wantedEndpoint) ?? eligibleRemotes[0];
    const mcpEndpoint = selectedRemote?.url ?? wantedEndpoint;
    const mcpSource: DiscoverySource | undefined = selectedRemote ? selectedRemote.source : found.get('mcp.endpoint')?.source;

    // Examine each representation independently of discovery source ranking.
    // An anchor can win that ranking while a second, machine-readable route exists.
    const advertised = cardBlocked ? offOriginRemotes[0] : selectedRemote;
    const target = advertised?.url ?? mcpEndpoint ?? externalEndpoint;
    if (target) observer?.select(target);
    if (root) for (const check of domainChecks(root, target)) add(state, check);
    const assessmentEndpoint = !mcpDisabled && target ? new URL(target) : undefined;
    if (assessmentEndpoint) {
      const evidence = state.evidence;
      evidence.hasEndpoint = true;
      evidence.blocked = remoteBlocked;
      if (home.status === 200) {
        if (advertisesMcp(parsed.head, pageUrl, assessmentEndpoint)) evidence.signals.push('head-metadata');
        if (advertisesMcp(headerEntries, pageUrl, assessmentEndpoint)) evidence.signals.push('http-header');
        if (advertised && !rootOnly) {
          const viaCatalog = advertised.source === 'ai-catalog';
          const cardLink = found.get(viaCatalog ? 'ai-catalog' : 'mcp.tool-card');
          if (cardLink && !cardLink.requiresJs && cardLink.source !== 'conventional-fallback') {
            evidence.signals.push(viaCatalog ? 'ai-catalog' : 'server-card');
          }
        }
      }
      evidence.html = html && home.status === 200
        ? textPointer(home.body, 'html', assessmentEndpoint, pageUrl) : 'unavailable';
      if (!disabled.has('llmsTxt')) {
        const llms = fetched.get('llms-txt');
        evidence.llmsTxt = llms?.status === 200 && ['text/plain', 'text/markdown'].includes(mediaType(llms.contentType))
          ? textPointer(llms.body, 'markdown', assessmentEndpoint, new URL(llms.url)) : 'unavailable';
      }
    }
    if (!mcpDisabled && selectedRemote && !found.has('mcp.endpoint')) {
      const check = state.checks.find((candidate) => candidate.id === 'discovery.mcp.endpoint');
      if (check && check.status === 'skip') {
        check.status = 'warn';
        check.discoverySource = selectedRemote.source;
        const label = selectedRemote.source === 'ai-catalog' ? 'AI Catalog server card' : 'MCP card';
        check.observed = `not linked from the homepage; the ${label} advertises ${selectedRemote.url}`;
        check.remediation = 'Add a plain <a href> to the MCP endpoint on the homepage so people and text-only clients can find it.';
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
    if (!mcpDisabled && cardBlocked) {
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
        observed: publishedTransport ? 'advertised MCP server is off-origin' :
          `advertised MCP server is off-origin (${offOriginRemotes.map((remote) => remote.url).join(', ')}); pass --allow-cross-origin to probe it`,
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
        const answered = successfulRpc(discover, 1);
        if (answered && !legacyOffered(discover.data.result.supportedVersions)) {
          const problem = handshakeProblem(discover.data.result, true);
          if (problem) throw new Error(problem);
          outcome = discover;
          method = 'server/discover';
          protocolVersion = MCP_MODERN_VERSION;
          serverName = discover.data.result.serverInfo?.name ?? discover.data.result._meta?.['io.modelcontextprotocol/serverInfo']?.name;
        } else {
          if (discover.data?.error?.code === -32022 && !legacyOffered(discover.data.error.data?.supported)) {
            throw new Error('No compatible version in the server’s protocol rejection.');
          }
          if (!answered && discover.status === 200 && !discover.data?.error) throw new Error('Invalid server/discover response.');
          const init = await rpc(state, mcpEndpoint, {
            jsonrpc: '2.0',
            id: 2,
            method: 'initialize',
            params: { protocolVersion: MCP_LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'agentgate-doctor', version: VERSION } },
          });
          if (successfulRpc(init, 2)) {
            const problem = handshakeProblem(init.data.result, false);
            if (problem) throw new Error(problem);
            if (init.sessionId !== undefined && !/^[!-~]{1,2048}$/.test(init.sessionId)) throw new Error('Invalid MCP session ID.');
            const notified = await rpc(state, mcpEndpoint, {
              jsonrpc: '2.0', method: 'notifications/initialized', params: {},
            }, {
              'mcp-protocol-version': init.data.result.protocolVersion,
              ...(init.sessionId ? { 'mcp-session-id': init.sessionId } : {}),
            });
            if (notified.status < 200 || notified.status >= 300) {
              throw new Error('notifications/initialized returned HTTP ' + notified.status);
            }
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

      let listed: ReturnType<typeof readListedTools> | undefined;
      if (outcome && method) {
        // A successful fallback handshake supersedes an earlier denial.
        state.evidence.denied = undefined;
        state.handshake = { method, protocolVersion, serverName, session: Boolean(outcome.sessionId) };
        if (outcome.data.result.capabilities.tools === undefined) {
          state.evidence.noTools = options.expectedTools?.length ? 'fail' : 'skip';
          add(state, { id: 'mcp.tools-list', title: 'MCP tools/list', status: 'skip', observed: 'No tools capability declared.' });
          if (options.expectedTools?.length) {
            add(state, { id: 'mcp.expected-tools', title: 'Expected tools are listed', status: 'fail',
              expected: options.expectedTools.join(', '), observed: 'No tools capability declared.' });
          }
        }
      }
      if (outcome && method && protocolVersion && !state.evidence.noTools) {
        const modern = method === 'server/discover';
        try {
          listed = await listTools(state, mcpEndpoint, modern ? { _meta: modernMeta } : {}, {
            ...(outcome.sessionId ? { 'mcp-session-id': outcome.sessionId } : {}),
            'mcp-protocol-version': protocolVersion,
            ...(modern ? { 'mcp-method': 'tools/list' } : {}),
          });
          state.tools = [...listed.keys()];
          add(state, {
            id: 'mcp.tools-list',
            title: 'MCP tools/list',
            status: 'pass',
            expected: 'a tools list',
            observed: `${listed.size} tool(s): ${state.tools.join(', ') || 'none'}`,
          });
        } catch (error) {
          add(state, {
            id: 'mcp.tools-list', title: 'MCP tools/list', status: 'fail', observed: describeError(error),
            remediation: 'Serve a successful tools/list response with a tools array and unique tool names.',
          });
        }
      }

      // 7. The advertised documents must agree with a successful tools/list.
      if (listed) {
        if (observer) {
          const result = outcome!.data.result;
          const version = result.serverInfo?.version ?? result._meta?.['io.modelcontextprotocol/serverInfo']?.version;
          observer.listed(listed, version, result.instructions, outcome!.sessionId);
        }
        const guidance = compactGuidance(listed, outcome?.data.result.instructions);
        if (guidance) {
          add(state, {
            id: 'mcp.compact-guidance',
            title: 'Compact responses are explained to agents',
            status: guidance.missing ? 'warn' : 'pass',
            expected: 'Compact mode is mentioned in each applicable tool description or the MCP server instructions.',
            observed: guidance.missing ? `Missing compact guidance for ${guidance.missing}` : `Compact guidance found for ${guidance.count} tool(s)`,
            ...(guidance.missing ? {
              remediation: 'In the tool description or MCP instructions, explain when to use responseMode: "compact" and what the full result adds.',
            } : {}),
          });
        }

        const card = fetched.get('mcp.tool-card');
        if (card?.status === 200) {
          const differences = toolCardDifferences(card.body, listed, method === 'server/discover');
          add(state, {
            id: 'mcp.tool-card-matches',
            title: 'MCP tool card matches tools/list',
            status: differences ? 'fail' : 'pass',
            expected: 'same unique tool names, inputSchema, outputSchema and annotations for this caller',
            observed: differences || `${listed.size} tool(s) match`,
            ...(differences ? { remediation: 'Generate the card and tools/list from the same tool definitions and caller permissions.' } : {}),
          });
        }

        if (options.expectedTools?.length) {
          const missing = options.expectedTools.filter((name) => !listed.has(name));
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
          const unknown = names.filter((name) => !listed.has(name));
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
        const versions = selectedRemote?.supportedProtocolVersions;
        const supported = versionList(versions) ? versions : undefined;
        const endpointAgrees = !selectedRemote || selectedRemote.url === mcpEndpoint;
        const versionAgrees = versions === undefined || (supported && (!protocolVersion || supported.includes(protocolVersion)));
        const reachable = Boolean(outcome);
        const consistent = reachable && endpointAgrees && versionAgrees;
        add(state, {
          id: 'mcp.connection-card',
          title: 'MCP connection card is consistent',
          status: consistent ? 'pass' : 'fail',
          expected: `remote ${mcpEndpoint} answers; negotiated protocol among supportedProtocolVersions`,
          observed: `remote ${selectedRemote?.url ?? '(none)'}${selectedRemote?.transport ? ` (${selectedRemote.transport})` : ''}; supported ${supported?.join(', ') ?? (versions === undefined ? '(not declared)' : '(invalid version list)')}; negotiated ${protocolVersion ?? '(none - handshake failed)'}`,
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
    const negotiated = options.frontDoor ? await checkFrontDoor(state, home, parsed.head, found, disabled, assessmentEndpoint) : undefined;
    if (options.storefront && html && home.status === 200) {
      const markdown = await storefrontMarkdown(state, home, [...parsed.head, ...headerEntries], negotiated);
      for (const check of storefrontChecks(home.body, parsed.scripts, markdown)) add(state, check);
    } else if (options.storefront) {
      add(state, { id: 'storefront.catalog', title: 'Initial product JSON-LD', status: 'skip', observed: 'requires an HTTP 200 HTML page' });
    }
    if (options.frontDoor || origin) await checkDocuments(state, documents, origin);
    if (checkUcp) {
      const response = await boundedFetch(state, ucpTarget, {
        headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'manual',
      }, true).catch(() => undefined);
      add(state, ucpProfileCheck(response, ucpAdvertised));
    }
    if (options.registry && !mcpDisabled) add(state, await checkRegistry(state, options.registry, target));
  }

  if (!home || disabled.has('mcp')) {
    const observed = home ? 'surface disabled (mcp)' : 'homepage unreachable';
    if (options.domainRoot) {
      add(state, { id: 'domain-root.mcp', title: 'MCP discovery from the domain root', status: 'skip', observed });
      add(state, { id: 'domain-root.alias', title: 'Optional MCP connection card alias', status: 'skip', observed });
    }
    if (options.registry) add(state, { id: 'registry.mcp', title: 'Official MCP Registry listing', status: 'skip', observed });
  }

  add(state, {
    id: 'doctor.never-calls-tools',
    title: 'Website checks never call business tools',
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
    assessments: assessMcp(state.evidence, disabled.has('mcp'), state.incomplete, state.handshake,
      state.checks.some(check => check.id === 'mcp.tools-list' && check.status === 'pass'), state.tools.length),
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
  if (report.assessments) {
    const { machineReadable, textOnly, connection, clientNote } = report.assessments;
    lines.push('MCP assessments (advisory)');
    for (const [title, assessment] of [
      ['Machine-readable discovery', machineReadable],
      ['Text-only discoverability', textOnly],
      ['Connection readiness', connection],
    ] as const) {
      lines.push(`${MARK[assessment.status]} ${title} - ${assessment.summary}`);
      if (assessment.guidance) lines.push('     ' + assessment.guidance);
    }
    lines.push(clientNote, '', 'Checks');
  }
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
