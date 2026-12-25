import { createHash } from 'node:crypto';
import type { AgentGateway } from './gateway.ts';
import type { AuditEvent } from './types.ts';
import { VERSION } from './version.ts';
import { readGovernanceReport, type GovernanceReport, type GovernanceActivity, type GovernanceDeclaration } from './governance-format.ts';
export type { GovernanceReport, GovernanceActivity, GovernanceDeclaration } from './governance-format.ts';

export interface GovernanceOptions {
  /** Stable, non-sensitive deployment label. Only reports for the same label compare. */
  deployment: string;
  /** Non-sensitive release label, for example a build number or commit. */
  release: string;
  /** Optional host assertions. Test references are labels, never URLs or test contents. */
  declarations?: readonly GovernanceDeclaration[];
  /** Explicit observation window. Omit if no counts were collected. */
  activity?: GovernanceActivity;
}

/** Bounded process-local counters. Retains no events or identifiers. */
export function createGovernanceCounter() {
  const startedAt = new Date().toISOString();
  const counts = { request: 0, tool_call: 0, a2a_message: 0, approval: 0 };
  let saturated = false;
  return {
    onEvent({ type }: AuditEvent) {
      if (!Object.hasOwn(counts, type)) return;
      if (counts[type] === Number.MAX_SAFE_INTEGER) saturated = true;
      else counts[type]++;
    },
    snapshot(): GovernanceActivity {
      return {
        source: 'onEvent', coverage: 'single-worker', startedAt, endedAt: new Date().toISOString(),
        counts: { ...counts }, saturated,
      };
    },
  };
}

function digest(value: string): string {
  return '#' + createHash('sha256').update(value).digest('hex');
}

// Preserve ordinary policy labels for private review. Fingerprint URIs,
// titles, paths and other free-form strings instead of copying them.
function identifier(value: string): string {
  return /^[a-zA-Z0-9_.:*-]{1,200}$/.test(value) ? value : digest(value);
}

function scopes(values: readonly string[] = []) {
  return Array.from(new Set(values), identifier);
}

function setDigest(values: readonly string[] = []) {
  return digest(JSON.stringify([...new Set(values)].sort()));
}

/** Capture one initialized gateway. No dispatch, authentication, approval or storage calls. */
export function buildGovernanceReport(gateway: AgentGateway, options: GovernanceOptions): GovernanceReport {
  const { registry, options: config } = gateway;
  const { auth, approvals, rateLimit, cors } = config;
  const matcher = approvals?.require;
  const matcherKind = typeof matcher === 'function' ? 'dynamic' : matcher?.includes('*') ? 'all'
    : matcher?.length ? 'listed' : 'none';

  // The gateway's built-in canRead compares the original resource/prompt
  // registration before its scope test. Wildcard isolates that comparison.
  const integrity = { id: '', name: '', anonymous: false, scopes: ['*'] };
  const policy: GovernanceReport['policy'] = {
    transport: {
      mcp: config.surfaces.mcp, a2a: config.surfaces.a2a, a2aScopes: scopes(config.a2a?.scopes),
      explicitToolPolicy: config.access?.requireExplicitPolicy !== false,
    },
    authentication: {
      required: auth?.required === true, staticKeys: !!auth?.keys?.length, oauth: !!auth?.oauth,
      verify: !!auth?.verify, authenticators: auth?.authenticators?.length ?? 0,
      oauthWildcardScope: auth?.oauth?.allowWildcardScope === true,
    },
    browser: {
      corsWildcard: cors?.origins?.includes('*') ?? false,
      allowPrivateNetwork: cors?.allowPrivateNetwork === true,
      originSet: setDigest(cors?.origins), additionalMcpHosts: setDigest(config.mcp?.allowedHosts),
    },
    approvals: approvals ? {
      require: matcherKind, authenticateApprover: !!approvals.authenticateApprover,
      allowAnonymousDecisions: approvals.allowAnonymousDecisions === true,
      separateRequester: approvals.separateRequester === true, ttlMs: approvals.ttlMs ?? 300_000,
    } : null,
    quota: rateLimit ? {
      max: rateLimit.max ?? 120, windowMs: rateLimit.windowMs ?? 60_000,
      trustProxy: rateLimit.trustProxy === true, storeConfigured: !!rateLimit.store,
    } : null,
    hooks: {
      audit: !!config.onEvent, beforeToolCall: !!config.hooks?.beforeToolCall,
      afterToolCall: !!config.hooks?.afterToolCall,
    },
    tools: registry.tools.list().map(tool => {
      const registered = gateway.registeredPolicy(tool);
      let consistent = registry.tools.get(tool.name) === tool;
      try {
        gateway.assertToolPolicyUnchanged(tool);
      } catch (error) {
        if (!(error instanceof Error && error.name === 'ToolPolicyChangedError')) throw error;
        consistent = false;
      }
      // Compare distinct scopes as well, so a repeated label cannot hide
      // the disappearance of another scope at the same array length.
      const live = new Set(tool.scopes);
      if (!registered.scopes.every(scope => live.has(scope))) consistent = false;
      const access = registered.scopes.length ? 'scoped' : tool.public === true ? 'public' : 'legacy';
      if (access === 'legacy' && config.access?.requireExplicitPolicy !== false) consistent = false;
      const required = registered.requiresApproval || matcherKind === 'all' ||
        (Array.isArray(matcher) && matcher.includes(tool.name));
      const title = tool.title ?? tool.annotations?.title;
      return {
        name: identifier(tool.name), titleDigest: title === undefined ? null : digest(title),
        owner: identifier(registry.tools.ownerOf(tool.name) ?? 'unknown'), consistent, access,
        scopes: scopes(registered.scopes), requiresApproval: registered.requiresApproval,
        approval: required ? 'required' : matcherKind === 'dynamic' ? 'conditional' : 'none',
        readOnlyHint: tool.annotations?.readOnlyHint ?? null,
      };
    }),
    resources: registry.resources.list().map(resource => ({
      id: digest(resource.uri), owner: identifier(registry.resources.ownerOf(resource.uri) ?? 'unknown'),
      scopes: scopes(resource.scopes),
      consistent: registry.resources.get(resource.uri) === resource && gateway.canRead(integrity, resource),
    })),
    prompts: registry.prompts.list().map(prompt => ({
      name: identifier(prompt.name), owner: identifier(registry.prompts.ownerOf(prompt.name) ?? 'unknown'),
      scopes: scopes(prompt.scopes),
      consistent: registry.prompts.get(prompt.name) === prompt && gateway.canRead(integrity, prompt),
    })),
    skills: registry.skills.list().map(skill => ({
      id: identifier(skill.id), owner: identifier(registry.skills.ownerOf(skill.id) ?? 'unknown'),
    })),
  };
  return readGovernanceReport({
    schemaVersion: 1, kind: 'agentgate-governance', source: 'gateway', agentgate: VERSION,
    deployment: options.deployment, release: options.release, capturedAt: new Date().toISOString(),
    policy, declarations: options.declarations ?? [], activity: options.activity ?? null,
    limitations: { dynamicRules: 'unevaluated', events: 'best-effort', businessEffects: 'unverified' },
  });
}

function inconsistentCount({ policy }: GovernanceReport) {
  return [...policy.tools, ...policy.resources, ...policy.prompts].filter(row => !row.consistent).length;
}

/** Redacted counts only. No tool, scope, host, resource or operator labels. */
export function summarizeGovernanceReport(input: unknown) {
  const report = readGovernanceReport(input);
  const { tools, prompts, resources, skills, transport, authentication, quota } = report.policy;
  const inconsistent = inconsistentCount(report);
  return {
    schemaVersion: 1 as const, kind: 'agentgate-governance-summary' as const,
    ok: inconsistent === 0, inconsistent,
    tools: {
      total: tools.length, public: tools.filter(tool => tool.access === 'public').length,
      scoped: tools.filter(tool => tool.access === 'scoped').length,
      legacy: tools.filter(tool => tool.access === 'legacy').length,
      approvalRequired: tools.filter(tool => tool.approval === 'required').length,
      conditional: tools.filter(tool => tool.approval === 'conditional').length,
    },
    prompts: { total: prompts.length, scoped: prompts.filter(row => row.scopes.length).length },
    resources: { total: resources.length, scoped: resources.filter(row => row.scopes.length).length },
    skills: skills.length, authenticationRequired: authentication.required,
    explicitToolPolicy: transport.explicitToolPolicy, quota: !!quota,
    declarations: report.declarations.length, activity: report.activity, limitations: report.limitations,
  };
}

/** Compare the policy and host declarations, excluding timestamps, release labels and activity. */
export function compareGovernanceReports(approved: unknown, candidate: unknown) {
  const before = readGovernanceReport(approved);
  const after = readGovernanceReport(candidate);
  if (before.deployment !== after.deployment) throw new TypeError('Governance deployment labels differ.');
  const changes: { area: string; field: string; count: number }[] = [];
  function change(area: string, field: string, count = 1) {
    const existing = changes.find(row => row.area === area && row.field === field);
    if (existing) existing.count += count;
    else changes.push({ area, field, count });
  }
  function fields<T extends object>(area: string, old: T | null, next: T | null) {
    if (!old || !next) {
      if (old !== next) change(area, 'configured');
      return;
    }
    // readGovernanceReport has fixed the field set and normalized scope sets.
    for (const key of Object.keys(old) as (keyof T & string)[]) {
      if (JSON.stringify(old[key]) !== JSON.stringify(next[key])) change(area, key);
    }
  }
  function collection<T extends object>(area: string, old: T[], next: T[], key: (row: T) => string) {
    const current = new Map(next.map(row => [key(row), row]));
    for (const item of old) {
      const match = current.get(key(item));
      if (!match) change(area, 'removed');
      else fields(area, item, match);
      current.delete(key(item));
    }
    if (current.size) change(area, 'added', current.size);
  }
  for (const area of ['transport', 'authentication', 'browser', 'approvals', 'quota', 'hooks'] as const) {
    fields(area, before.policy[area], after.policy[area]);
  }
  collection('tools', before.policy.tools, after.policy.tools, row => row.name);
  collection('prompts', before.policy.prompts, after.policy.prompts, row => row.name);
  collection('resources', before.policy.resources, after.policy.resources, row => row.id);
  collection('skills', before.policy.skills, after.policy.skills, row => row.id);
  collection('declarations', before.declarations, after.declarations, row => row.tool);
  const inconsistent = inconsistentCount(before) + inconsistentCount(after);
  return {
    schemaVersion: 1 as const, kind: 'agentgate-governance-diff' as const,
    ok: inconsistent === 0 && changes.length === 0, inconsistent, changes,
  };
}
