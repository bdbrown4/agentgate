import { createHash } from 'node:crypto';
import { probeSiteWithContract } from './doctor.ts';
import { canonical } from './doctor-tools.ts';
import { isRecord } from './json-object.ts';
import { VERSION } from './version.ts';

/** A profile labels the operator's view. It cannot authenticate a caller. */
export interface BaselineOptions {
  profile: string;
  timeoutMs?: number;
  /** One Authorization or X-API-Key header. Never stored in the artifact. */
  headers?: Record<string, string>;
  /** Required for authenticated capture. Comparison pins the approved endpoint. */
  endpoint?: string;
}

const hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;
type Hints = Record<typeof hints[number], boolean | null>;
type Fingerprint = {
  name: string;
  inputSchema: string;
  outputSchema: string | null;
  title: string | null;
  description: string | null;
  annotations: (Hints & { other: string }) | null;
};

/** Private, versioned, caller-specific MCP evidence. Approval happens separately. */
export interface DoctorBaseline {
  kind: 'agentgate-baseline';
  schemaVersion: 1;
  normalizationVersion: 1;
  agentgate: string;
  siteUrl: string;
  endpoint: string;
  profile: string;
  auth: 'anonymous' | 'authorization' | 'x-api-key';
  serverName: string | null;
  serverVersion: string | null;
  /** No external registry query or inference from the server version. */
  registryVersion: null;
  protocolVersion: string;
  instructions: string | null;
  tools: Fingerprint[];
}

type Change = { tool?: string; field: string; before?: boolean | null; after?: boolean | null };

/** Field names only, except for reviewable Boolean hints (null means absent). */
export interface BaselineComparison {
  kind: 'agentgate-baseline-comparison';
  schemaVersion: 1;
  status: 'pass' | 'review' | 'blocked' | 'inconclusive';
  reason: string;
  changes: Change[];
  toolCalls: 0;
}

/** Capture refused because evidence was insufficient or a required check failed. */
export class BaselineError extends Error {
  readonly status: 'blocked' | 'inconclusive';
  constructor(message: string, status: 'blocked' | 'inconclusive' = 'inconclusive') {
    super(message);
    this.name = 'BaselineError';
    this.status = status;
  }
}

const maxTools = 4096;
const toolName = /^[a-zA-Z0-9._-]{1,128}$/;
const profileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const version = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/;
const serverName = /^[a-zA-Z0-9_.@/ -]{1,200}$/;
const digest = /^sha256:[a-f0-9]{64}$/;

function requireValue(ok: unknown, message = 'invalid or unsupported baseline'): asserts ok {
  if (!ok) throw new BaselineError(message);
}

// Pin exact paths. A URL with userinfo, query, fragment, escaped delimiters,
// dot segments or an implicit different authority cannot be a review target.
function fixedUrl(raw: unknown): string {
  const problem = 'expected a fixed HTTPS URL or loopback HTTP URL without credentials, query or fragment';
  requireValue(typeof raw === 'string' && raw.length <= 4096, problem);
  const url = URL.parse(raw);
  requireValue(url && (url.protocol === 'https:' || (url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) && url.port !== '0' &&
    /^[a-zA-Z0-9._~/-]+$/.test(url.pathname) && !url.pathname.includes('//') &&
    (raw === url.origin || raw === url.origin + url.pathname), problem);
  return url.href;
}

function hash(value: unknown, context: 'schema' | 'data' = 'data'): string {
  return 'sha256:' + createHash('sha256').update(canonical(value, context)).digest('hex');
}

function textHash(value: unknown): string | null {
  if (value === undefined) return null;
  requireValue(typeof value === 'string', 'invalid text in the advertised contract');
  return hash(value);
}

function fingerprint(name: string, tool: Record<string, unknown>): Fingerprint {
  requireValue(toolName.test(name), 'unsupported MCP tool name');
  const fields = tool.annotations;
  let annotations: Fingerprint['annotations'] = null;
  if (isRecord(fields)) {
    const rest = { ...fields };
    const values = {} as Hints;
    for (const hint of hints) {
      values[hint] = (fields[hint] as boolean | undefined) ?? null;
      delete rest[hint];
    }
    annotations = { ...values, other: hash(rest) };
  }
  return {
    name, inputSchema: hash(tool.inputSchema, 'schema'),
    outputSchema: tool.outputSchema === undefined ? null : hash(tool.outputSchema, 'schema'),
    title: textHash(tool.title), description: textHash(tool.description), annotations,
  };
}

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  requireValue(isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function matches(value: unknown, pattern: RegExp) {
  return typeof value === 'string' && pattern.test(value);
}

// Validate even artifacts from the same major release before using their
// endpoints, credential profile or fields as a comparison target.
function validate(value: unknown): asserts value is DoctorBaseline {
  fields(value, ['kind', 'schemaVersion', 'normalizationVersion', 'agentgate', 'siteUrl', 'endpoint',
    'profile', 'auth', 'serverName', 'serverVersion', 'registryVersion', 'protocolVersion', 'instructions', 'tools']);
  requireValue(value.kind === 'agentgate-baseline' && value.schemaVersion === 1 && value.normalizationVersion === 1 &&
    matches(value.agentgate, version) && matches(value.profile, profileName) &&
    (value.auth === 'anonymous' || value.auth === 'authorization' || value.auth === 'x-api-key') &&
    (value.serverName === null || matches(value.serverName, serverName)) &&
    (value.serverVersion === null || matches(value.serverVersion, version)) && value.registryVersion === null &&
    matches(value.protocolVersion, version) &&
    (value.instructions === null || matches(value.instructions, digest)));
  const site = fixedUrl(value.siteUrl);
  const endpoint = fixedUrl(value.endpoint);
  requireValue(site === value.siteUrl && endpoint === value.endpoint && new URL(site).origin === new URL(endpoint).origin);
  requireValue(Array.isArray(value.tools) && value.tools.length <= maxTools);
  const seen = new Set<string>();
  for (const item of value.tools) {
    fields(item, ['name', 'inputSchema', 'outputSchema', 'title', 'description', 'annotations']);
    requireValue(typeof item.name === 'string' && toolName.test(item.name) && !seen.has(item.name));
    seen.add(item.name);
    requireValue(matches(item.inputSchema, digest));
    for (const part of [item.outputSchema, item.title, item.description]) requireValue(part === null || matches(part, digest));
    if (item.annotations !== null) {
      fields(item.annotations, [...hints, 'other']);
      requireValue(matches(item.annotations.other, digest));
      for (const hint of hints) requireValue(item.annotations[hint] === null || typeof item.annotations[hint] === 'boolean');
    }
  }
}

function credential(headers: BaselineOptions['headers']): { auth: DoctorBaseline['auth']; value?: string } {
  if (headers === undefined) return { auth: 'anonymous' };
  const entries = Object.entries(headers);
  requireValue(entries.length === 1, 'expected exactly one credential header');
  const [key, value] = entries[0];
  const auth = key.toLowerCase();
  requireValue((auth === 'authorization' || auth === 'x-api-key') && typeof value === 'string' &&
    value.trim() && !/[^\x20-\x7e]/.test(value), 'expected a non-empty Authorization or X-API-Key header');
  return { auth, value: value.trim() };
}

// The only free-form fields we retain are identifiers. Refuse a server that
// reflects a credential or session into those fields, including tool names.
function checkIdentifiers(values: (string | null)[], secret?: string) {
  if (!secret) return;
  requireValue(!values.some(label => label && (label === secret || (secret.length >= 4 && label.includes(secret)))),
    'credential material in an identifier');
}

async function collect(siteUrl: string, options: BaselineOptions, approved?: DoctorBaseline): Promise<DoctorBaseline> {
  const site = fixedUrl(siteUrl);
  const origin = new URL(site).origin;
  const { profile, timeoutMs } = options;
  requireValue(matches(profile, profileName), 'expected a short profile name');
  requireValue(timeoutMs === undefined || (Number.isSafeInteger(timeoutMs) && timeoutMs > 0), 'expected a positive integer timeout');
  const { auth, value } = credential(options.headers);
  if (approved) {
    requireValue(approved.profile === profile && approved.auth === auth, 'caller profile or credential type differs');
    requireValue(approved.siteUrl === site, 'site or base path differs');
    requireValue(options.endpoint === undefined || fixedUrl(options.endpoint) === approved.endpoint, 'endpoint pin conflicts with baseline');
  }
  const pin = approved?.endpoint ?? (options.endpoint !== undefined ? fixedUrl(options.endpoint) : undefined);
  requireValue(!pin || new URL(pin).origin === origin, 'endpoint must be on the site origin');
  requireValue(!value || pin, 'credentialed capture requires an explicit endpoint');
  const secret = auth === 'authorization' ? value?.replace(/^[^ ]+ +/, '') : value;
  checkIdentifiers([profile, site, pin ?? null, ...(approved?.tools.map(t => t.name) ?? [])], secret);
  const card = new URL('.well-known/mcp-server-card.json', site.endsWith('/') ? site : site + '/').href;
  let endpoint: string | undefined;
  let redirected = false;
  let tools: Fingerprint[] | undefined;
  let serverVersion: string | null = null;
  let instructions: string | null = null;
  let sessionId: string | undefined;
  const report = await probeSiteWithContract(site, {
    maxRedirects: 0,
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(value && { headers: { [auth]: value } }),
  }, {
    // No credentials on the homepage, catalog, arbitrary GETs or redirects.
    useHeaders: (target, method) => method === 'POST' ? target.href === pin : target.href === card,
    select(target) {
      if (pin && target !== pin) throw new BaselineError('MCP endpoint changed', 'blocked');
      endpoint = fixedUrl(target);
      requireValue(new URL(endpoint).origin === origin, 'MCP endpoint must be same-origin');
    },
    redirected() { redirected = true; },
    listed(listed, software, text, session) {
      requireValue(listed.size <= maxTools, 'baseline tool count exceeds the limit');
      requireValue(software === undefined || matches(software, version), 'invalid declared server version');
      serverVersion = (software as string | undefined) ?? null;
      instructions = textHash(text);
      sessionId = session;
      tools = [...listed.keys()].sort().map(name => fingerprint(name, listed.get(name)!));
    },
  });
  if (redirected) throw new BaselineError('MCP endpoint redirected', 'blocked');
  if (!endpoint || !tools || !report.handshake || report.incomplete) {
    throw new BaselineError('incomplete MCP evidence: ' + report.assessments.connection.outcome);
  }
  if (!report.ok) {
    const check = report.checks.find(c => c.status === 'fail' &&
      ['mcp.tool-card-matches', 'mcp.connection-card', 'guide.tools-match'].includes(c.id));
    throw new BaselineError(check ? 'Doctor check failed: ' + check.id : 'Doctor checks failed. Run Doctor to review the findings.', 'blocked');
  }
  const result: DoctorBaseline = {
    kind: 'agentgate-baseline', schemaVersion: 1, normalizationVersion: 1, agentgate: VERSION,
    siteUrl: site, endpoint, profile, auth, serverName: report.handshake.serverName ?? null,
    serverVersion, registryVersion: null, protocolVersion: report.handshake.protocolVersion!, instructions, tools,
  };
  validate(result);
  const identifiers = [result.serverName, result.serverVersion, result.protocolVersion, ...tools.map(tool => tool.name)];
  checkIdentifiers(identifiers, secret);
  checkIdentifiers(identifiers, sessionId);
  return result;
}

/** Capture a complete Doctor listing without executing business tools. */
export async function captureBaseline(siteUrl: string, options: BaselineOptions): Promise<DoctorBaseline> {
  try {
    return await collect(siteUrl, options);
  } catch (error) {
    if (error instanceof BaselineError) throw error;
    throw new BaselineError('could not collect a valid MCP contract');
  }
}

function differences(previous: DoctorBaseline, current: DoctorBaseline): Change[] {
  const changes: Change[] = [];
  for (const field of ['serverVersion', 'instructions'] as const) {
    if (previous[field] !== current[field]) changes.push({ field });
  }
  const before = new Map(previous.tools.map(t => [t.name, t]));
  const after = new Map(current.tools.map(t => [t.name, t]));
  for (const tool of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(tool), b = after.get(tool);
    if (!a || !b) {
      changes.push({ tool, field: a ? 'removed' : 'added' });
      continue;
    }
    for (const field of ['title', 'description', 'inputSchema', 'outputSchema'] as const) {
      if (a[field] !== b[field]) changes.push({ tool, field });
    }
    if (a.annotations?.other !== b.annotations?.other) changes.push({ tool, field: 'annotations' });
    for (const hint of hints) {
      const left = a.annotations?.[hint] ?? null;
      const right = b.annotations?.[hint] ?? null;
      if (left !== right) changes.push({ tool, field: 'annotations.' + hint, before: left, after: right });
    }
  }
  return changes;
}

/** Compare against an independently reviewed artifact from the same caller profile. */
export async function compareBaseline(siteUrl: string, approved: unknown, options: BaselineOptions): Promise<BaselineComparison> {
  const result = (status: BaselineComparison['status'], reason: string, changes: Change[] = []): BaselineComparison =>
    ({ kind: 'agentgate-baseline-comparison', schemaVersion: 1, status, reason, changes, toolCalls: 0 });
  try {
    const previous = structuredClone(approved);
    validate(previous);
    const current = await collect(siteUrl, options, previous);
    if (previous.serverName !== current.serverName) return result('blocked', 'server identity changed', [{ field: 'serverName' }]);
    if (previous.protocolVersion !== current.protocolVersion) {
      return result('review', 'negotiated protocol changed. Review before comparing contracts.', [{ field: 'protocolVersion' }]);
    }
    const changes = differences(previous, current);
    return changes.length ? result('review', 'MCP contract changed', changes) : result('pass', 'MCP contract matches');
  } catch (error) {
    return error instanceof BaselineError ? result(error.status, error.message)
      : result('inconclusive', 'could not collect a valid MCP contract');
  }
}
