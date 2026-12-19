/** An application owner's assertion, linked to an independent release test. */
export interface GovernanceDeclaration {
  tool: string;
  effect: 'read' | 'write' | 'delete' | 'send' | 'execute';
  consent: 'none' | 'application' | 'external' | 'unknown';
  testRef: string;
}

/** Aggregate observations for one time window. Counts describe events, not outcomes. */
export interface GovernanceActivity {
  source: 'onEvent' | 'host';
  coverage: 'single-worker' | 'partial' | 'fleet';
  startedAt: string;
  endedAt: string;
  counts: { request: number; tool_call: number; a2a_message: number; approval: number };
  saturated: boolean;
}

/** Private policy snapshot of one initialized gateway. Names, ownership and scopes can be sensitive. */
export interface GovernanceReport {
  schemaVersion: 1;
  kind: 'agentgate-governance';
  source: 'gateway';
  agentgate: string;
  deployment: string;
  release: string;
  capturedAt: string;
  policy: {
    transport: { mcp: boolean; a2a: boolean; a2aScopes: string[]; explicitToolPolicy: boolean };
    authentication: {
      required: boolean;
      staticKeys: boolean;
      oauth: boolean;
      verify: boolean;
      authenticators: number;
      oauthWildcardScope: boolean;
    };
    browser: {
      corsWildcard: boolean;
      allowPrivateNetwork: boolean;
      originSet: string;
      additionalMcpHosts: string;
    };
    approvals: {
      require: 'none' | 'listed' | 'all' | 'dynamic';
      authenticateApprover: boolean;
      allowAnonymousDecisions: boolean;
      separateRequester: boolean;
      ttlMs: number;
    } | null;
    quota: { max: number; windowMs: number; trustProxy: boolean; storeConfigured: boolean } | null;
    hooks: { audit: boolean; beforeToolCall: boolean; afterToolCall: boolean };
    tools: {
      name: string;
      titleDigest: string | null;
      owner: string;
      scopes: string[];
      consistent: boolean;
      access: 'public' | 'scoped' | 'legacy';
      requiresApproval: boolean;
      approval: 'required' | 'conditional' | 'none';
      readOnlyHint: boolean | null;
    }[];
    resources: { id: string; owner: string; scopes: string[]; consistent: boolean }[];
    prompts: { name: string; owner: string; scopes: string[]; consistent: boolean }[];
    skills: { id: string; owner: string }[];
  };
  declarations: GovernanceDeclaration[];
  /** Null when no observation window was supplied. */
  activity: GovernanceActivity | null;
  limitations: { dynamicRules: 'unevaluated'; events: 'best-effort'; businessEffects: 'unverified' };
}

// Private artifacts are data, even when they come from another team. Decode
// into fresh records in a fixed order. Never echo values in diagnostics.
type Read<T> = (input: unknown) => T;

function check(condition: unknown): asserts condition {
  if (!condition) throw new TypeError('Invalid AgentGate governance report.');
}

function field(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  check(descriptor && 'value' in descriptor);
  return descriptor.value;
}

function record<S extends Record<string, Read<unknown>>>(shape: S) {
  const keys = Object.keys(shape);
  return (input: unknown) => {
    check(input && typeof input === 'object' && !Array.isArray(input));
    check(Object.keys(input).length === keys.length);
    const result: Record<string, unknown> = {};
    for (const key of keys) result[key] = shape[key](field(input, key));
    return result as { [K in keyof S]: ReturnType<S[K]> };
  };
}

function choice<const T extends string | number>(...choices: T[]): Read<T> {
  return input => {
    check(choices.includes(input as T));
    return input as T;
  };
}

function optional<T>(read: Read<T>): Read<T | null> {
  return input => input === null ? null : read(input);
}

// Registry order, JSON key order and scope order do not affect policy.
function list<T>(read: Read<T>, key: (entry: T) => string): Read<T[]> {
  return input => {
    check(Array.isArray(input) && input.length <= 10_000 && Object.keys(input).length === input.length);
    const entries = Array.from({ length: input.length }, (_, i) => read(field(input, String(i))));
    check(new Set(entries.map(key)).size === entries.length);
    return entries.sort((a, b) => key(a) === key(b) ? 0 : key(a) < key(b) ? -1 : 1);
  };
}

const bool = (v: unknown) => { check(typeof v === 'boolean'); return v; };
const count = (v: unknown) => { check(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0); return v; };
const isoDate = (v: unknown) => {
  check(typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v);
  return v;
};
const label = (v: unknown) => {
  check(typeof v === 'string' && /^[a-zA-Z0-9_.+-]{1,128}$/.test(v));
  return v;
};
const digest = (v: unknown) => {
  check(typeof v === 'string' && /^#[0-9a-f]{64}$/.test(v));
  return v;
};
const identifier = (v: unknown) => {
  check(typeof v === 'string');
  if (v.startsWith('#')) return digest(v);
  check(/^[a-zA-Z0-9_.:*-]{1,200}$/.test(v));
  return v;
};
const scopes = list(identifier, scope => scope);
const registered = { owner: identifier, scopes, consistent: bool };

const declaration = record({
  tool: identifier, effect: choice('read', 'write', 'delete', 'send', 'execute'),
  consent: choice('none', 'application', 'external', 'unknown'), testRef: label,
});
const activity = record({
  source: choice('onEvent', 'host'),
  coverage: choice('single-worker', 'partial', 'fleet'),
  startedAt: isoDate, endedAt: isoDate,
  counts: record({ request: count, tool_call: count, a2a_message: count, approval: count }),
  saturated: bool,
});
const policy = record({
  transport: record({ mcp: bool, a2a: bool, a2aScopes: scopes, explicitToolPolicy: bool }),
  authentication: record({
    required: bool, staticKeys: bool, oauth: bool, verify: bool, authenticators: count,
    oauthWildcardScope: bool,
  }),
  browser: record({
    corsWildcard: bool, allowPrivateNetwork: bool, originSet: digest, additionalMcpHosts: digest,
  }),
  approvals: optional(record({
    require: choice('none', 'listed', 'all', 'dynamic'),
    authenticateApprover: bool, allowAnonymousDecisions: bool, separateRequester: bool, ttlMs: count,
  })),
  quota: optional(record({ max: count, windowMs: count, trustProxy: bool, storeConfigured: bool })),
  hooks: record({ audit: bool, beforeToolCall: bool, afterToolCall: bool }),
  tools: list(record({
    name: identifier, titleDigest: optional(digest), ...registered,
    access: choice('public', 'scoped', 'legacy'), requiresApproval: bool,
    approval: choice('required', 'conditional', 'none'), readOnlyHint: optional(bool),
  }), row => row.name),
  resources: list(record({ id: digest, ...registered }), row => row.id),
  prompts: list(record({ name: identifier, ...registered }), row => row.name),
  skills: list(record({ id: identifier, owner: identifier }), row => row.id),
});
const decode = record({
  schemaVersion: choice(1), kind: choice('agentgate-governance'), source: choice('gateway'),
  agentgate: label, deployment: label, release: label, capturedAt: isoDate,
  policy, declarations: list(declaration, row => row.tool), activity: optional(activity),
  limitations: record({
    dynamicRules: choice('unevaluated'), events: choice('best-effort'), businessEffects: choice('unverified'),
  }),
});

export function readGovernanceReport(input: unknown): GovernanceReport {
  const report = decode(input);
  const { approvals, tools } = report.policy;
  const names = new Set(tools.map(tool => tool.name));
  for (const entry of report.declarations) check(names.has(entry.tool));
  for (const tool of tools) {
    check((tool.access === 'scoped') === (tool.scopes.length > 0));
    if (tool.consistent && report.policy.transport.explicitToolPolicy) check(tool.access !== 'legacy');
    if (tool.requiresApproval || approvals?.require === 'all') check(approvals && tool.approval === 'required');
    else if (approvals?.require === 'dynamic') check(tool.approval === 'conditional');
    else if (approvals?.require === 'listed') check(tool.approval !== 'conditional');
    else check(tool.approval === 'none');
  }
  if (report.activity) check(report.activity.startedAt <= report.activity.endedAt);
  return report;
}
