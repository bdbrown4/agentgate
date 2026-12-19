import { ConfigurationError, createAgentGateway, type AgentGateway } from '../gateway.ts';
import type { GatewayOptions } from '../types.ts';
import { endpoint } from './http.ts';
import { attachControls, canStart, compileControls } from './controls.ts';
import { federateA2A } from './a2a.ts';
import { importMcp } from './mcp.ts';
import { beginInventory, createFederationInventory, finishInventory, type FederationInventoryOptions,
  type FederationInventoryReport } from './inventory.ts';
import type { FederationOptions, FederationSource, FederatedAccess } from './types.ts';

export type { FederationOptions, FederationSource, FederatedAccess, FederatedMcp, FederatedA2A,
  FederationControls, FederationEvent } from './types.ts';
export { createFederationInventory, compareFederationInventories } from './inventory.ts';
export type { FederationInventory, FederationInventoryOptions, FederationInventoryMetadata, FederationInventoryReport,
  FederationInventoryOperation, FederationInventorySource, FederationInventoryDiff } from './inventory.ts';

function requireConfig(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new ConfigurationError('Federation: ' + reason);
}

function checkAccess(access: FederatedAccess, options: GatewayOptions) {
  requireConfig(access && typeof access === 'object' &&
    (access.public === undefined || typeof access.public === 'boolean'), 'invalid access declaration');
  const { scopes } = access;
  if (scopes !== undefined) {
    requireConfig(Array.isArray(scopes) && scopes.length > 0 &&
      [...scopes].every(scope => typeof scope === 'string' && scope.trim()), 'expected nonempty scopes');
    const auth = options.auth;
    requireConfig(auth?.keys?.length || auth?.authenticators?.length || auth?.verify || auth?.oauth,
      'scoped imports need a local identity source');
  }
  requireConfig((access.public === true) !== (scopes !== undefined),
    'declare public: true or nonempty scopes for each import');
}

function checkSource(source: FederationSource, seen: Set<string>) {
  requireConfig(source && typeof source.namespace === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(source.namespace) && !source.namespace.includes('__'),
    'use a short namespace without double underscores');
  requireConfig(!seen.has(source.namespace), 'duplicate namespace ' + source.namespace);
  seen.add(source.namespace);
  requireConfig(source.timeoutMs === undefined || (Number.isSafeInteger(source.timeoutMs) &&
    source.timeoutMs > 0 && source.timeoutMs <= 2_147_483_647), 'expected a positive timeout in milliseconds');
  requireConfig((source.fetch === undefined || typeof source.fetch === 'function') &&
    (source.headers === undefined || typeof source.headers === 'function'), 'expected fetch and headers functions');
  try { endpoint(source); } catch { throw new ConfigurationError('Federation: invalid URL for ' + source.namespace); }
}

function prepare(options: GatewayOptions, federation: FederationOptions) {
  const { mcp = [], a2a = [] } = federation;
  const controls = compileControls(federation.controls);
  requireConfig(Array.isArray(mcp) && Array.isArray(a2a), 'expected arrays of MCP servers and A2A agents');
  requireConfig(!mcp.length || options.surfaces?.mcp !== false, 'MCP is disabled');
  requireConfig(!a2a.length || options.surfaces?.a2a !== false, 'A2A is disabled');

  // Check every local declaration before contacting any upstream. Keep the
  // imported endpoints and permissions independent of caller-owned objects.
  const servers = new Set<string>();
  const agents = new Set<string>();
  const tools = new Set(options.mcp?.tools?.map(t => t.name));
  const skills = new Set(options.a2a?.skills?.map(s => s.id));
  const sources = mcp.map(source => {
    checkSource(source, servers);
    requireConfig(source.protocolVersion === undefined || source.protocolVersion === '2025-11-25' ||
      source.protocolVersion === '2026-07-28', 'unsupported upstream MCP revision');
    requireConfig(source.tools && typeof source.tools === 'object' && !Array.isArray(source.tools) &&
      Object.keys(source.tools).length, 'select at least one MCP tool');
    for (const [name, access] of Object.entries(source.tools)) {
      const full = source.namespace + '__' + name;
      requireConfig(/^[A-Za-z0-9_.-]+$/.test(name) && full.length <= 128 && !tools.has(full),
        'invalid or duplicate MCP tool ' + full);
      tools.add(full);
      checkAccess(access, options);
      requireConfig(access.requiresApproval === undefined || typeof access.requiresApproval === 'boolean',
        'invalid approval policy for ' + full);
      requireConfig(!access.requiresApproval || options.approvals, 'missing approval service for ' + full);
      const hints = access.annotations;
      if (hints !== undefined) {
        requireConfig(hints !== null && typeof hints === 'object' && !Array.isArray(hints) &&
          Object.entries(hints).every(([key, value]) => key === 'title'
            ? typeof value === 'string'
            : ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'].includes(key) &&
              typeof value === 'boolean'), 'invalid local annotations for ' + full);
      }
    }
    return attachControls({ ...source, tools: structuredClone(source.tools) }, 'mcp', controls);
  });
  const peers = a2a.map(source => {
    checkSource(source, agents);
    checkAccess(source, options);
    requireConfig(source.version === undefined || source.version === '0.3' || source.version === '1.0',
      'unsupported upstream A2A revision');
    if (source.cardUrl !== undefined) {
      try { endpoint(source, new URL(source.cardUrl, source.url).href); } catch {
        throw new ConfigurationError('Federation: expected a same-origin card for ' + source.namespace);
      }
    }
    requireConfig(Array.isArray(source.skills) && source.skills.length, 'select at least one A2A skill');
    for (const skill of source.skills) {
      requireConfig(typeof skill === 'string' && skill.trim(), 'invalid A2A skill ID');
      const full = source.namespace + '__' + skill;
      requireConfig(!skills.has(full), 'duplicate A2A skill ' + full);
      skills.add(full);
    }
    return attachControls({ ...source, skills: [...source.skills], scopes: source.scopes && [...source.scopes] }, 'a2a', controls);
  });
  return { controls, sources, peers };
}

/** Validate the selected imports offline. Never contacts a peer or reads a switch or credential provider. */
export function planFederation(
  options: GatewayOptions, federation: FederationOptions, review: FederationInventoryOptions,
): FederationInventoryReport {
  const { controls, sources, peers } = prepare(options, federation);
  const report = beginInventory(createFederationInventory(review), options, sources, peers, controls);
  report.status = 'planned';
  return report;
}

/**
 * Discover selected upstream contracts before exposing the composed gateway.
 * Inputs are host configuration. No client can choose a new upstream address.
 * Recreate the gateway to refresh a snapshot when upstream schemas change.
 */
export async function createFederatedGateway(options: GatewayOptions, federation: FederationOptions): Promise<AgentGateway> {
  const { controls, sources, peers } = prepare(options, federation);
  const inventory = federation.inventory && beginInventory(federation.inventory, options, sources, peers, controls);
  try {
    const empty = !sources.length && !peers.length;
    if (empty || !await canStart(controls, [...sources, ...peers])) {
      const local = createAgentGateway(options);
      finishInventory(inventory, empty ? 'ready' : 'disabled');
      return local;
    }
    const [imported, handlers] = await Promise.all([
      Promise.all(sources.map(importMcp)),
      peers.length ? federateA2A(options.a2a, peers) : options.a2a,
    ]);
    const combined = createAgentGateway({ ...options, a2a: handlers });
    for (const [index, list] of imported.entries()) {
      combined.use({
        name: 'federation:' + sources[index].namespace,
        setup(api) { for (const tool of list) api.tool(tool); },
      });
    }
    finishInventory(inventory, 'ready');
    return combined;
  } catch (error) {
    finishInventory(inventory, 'failed');
    throw error;
  }
}
