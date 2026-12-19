import { createHash } from 'node:crypto';
import { canonical } from '../doctor-tools.ts';
import { ConfigurationError } from '../gateway.ts';
import type { GatewayOptions } from '../types.ts';
import { VERSION } from '../version.ts';
import type { AgentSkill } from '../surfaces/a2a.ts';
import type { McpTool, McpToolAnnotations } from '../surfaces/mcp.ts';
import type { FederatedA2A, FederatedMcp, FederationControls, FederationEvent, FederationSource } from './types.ts';

/** Operator declarations only. No remote discovery or approval depends on this metadata. */
export interface FederationInventoryMetadata {
  owner?: string;
  reviewRef?: string;
  reviewStatus?: 'approved' | 'pending' | 'retired' | 'unknown';
  reviewedAt?: string;
  expiresAt?: string;
  dataClass?: string;
  credentialStatus?: 'active' | 'revoked' | 'not-applicable' | 'unknown';
}

export interface FederationInventoryOptions {
  deployment: string;
  /** Short, non-sensitive labels, keyed by protocol and namespace, e.g. "mcp:stock". */
  metadata?: Record<string, FederationInventoryMetadata>;
}

export interface FederationInventoryOperation {
  remoteName: string;
  localName: string;
  /** The import declaration. Transport authentication and local A2A scopes still apply. */
  access: 'public' | 'scoped';
  scopes: string[];
  approval: 'required' | 'conditional' | 'not-required' | 'not-applicable';
  annotations?: Omit<McpToolAnnotations, 'title'>;
  titleFingerprint?: string;
}

type Protocol = FederationEvent['protocol'];
type SwitchObservation = { outcome: 'allowed' | 'blocked' | 'timeout'; at: string };
type ExchangeObservation = Pick<FederationEvent, 'operation' | 'outcome' | 'durationMs'> & { at: string };

export interface FederationInventorySource {
  protocol: Protocol;
  namespace: string;
  metadata: FederationInventoryMetadata;
  status: 'configured' | 'disabled' | 'failed' | 'not-imported' | 'imported';
  destinationFingerprint: string;
  contractFingerprint: string | null;
  configuredProtocol: string;
  observedProtocol: string | null;
  protocolEvidence: 'negotiated' | 'advertised' | 'unknown';
  reportedVersion: string | null;
  transport: 'restricted-https' | 'custom' | 'default';
  switchMode: 'unconfigured' | 'dynamic' | 'enabled' | 'disabled';
  serviceHeaders: boolean;
  authenticationRequired: boolean;
  gatewayScopes: string[];
  operations: FederationInventoryOperation[];
  lastSwitch: SwitchObservation | null;
  lastExchange: ExchangeObservation | null;
}

export interface FederationInventoryReport {
  kind: 'agentgate-federation-inventory';
  schemaVersion: 1;
  agentgate: string;
  deployment: string;
  capturedAt: string;
  status: 'planned' | 'initializing' | 'ready' | 'disabled' | 'failed';
  sources: FederationInventorySource[];
}

/** Read-only, process-local recorder for a single gateway startup attempt. */
export interface FederationInventory {
  /** This attempt's validated declarations, captured before checking the live switch. */
  plan(): FederationInventoryReport;
  /** Private operational record. Contains selected operation names and scopes. */
  snapshot(): FederationInventoryReport;
  /** Counts only. Never includes source names, scope names or fingerprints. */
  summary(): { status: FederationInventoryReport['status']; configured: number; imported: number; failed: number; disabled: number };
}

function invalid(message: string): never { throw new ConfigurationError('Federation inventory: ' + message); }
function now() { return new Date().toISOString(); }
function digest(data: string) { return 'sha256:' + createHash('sha256').update(data).digest('hex'); }

// Named operations and scopes belong to the private report. Replace free-form
// identifiers (including URL-shaped skill IDs and scopes) with a stable handle.
function identifier(value: string) {
  return /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : '#' + digest(value);
}

function scopes(values?: readonly string[]) {
  return [...new Set((values ?? []).map(identifier))].sort();
}

function label(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9 _.:#-]{0,95}$/.test(value)) {
    invalid('use short, non-sensitive deployment and review labels');
  }
  return value;
}

function timestamp(value: string) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    invalid('expected UTC review timestamps');
  }
  return new Date(value).toISOString();
}

function reviewOptions(options: FederationInventoryOptions): FederationInventoryOptions {
  const deployment = label(options?.deployment);
  const metadata: Record<string, FederationInventoryMetadata> = {};
  for (const [key, value] of Object.entries(options.metadata ?? {})) {
    if (!/^(mcp|a2a):[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(key) || !value || typeof value !== 'object' || Array.isArray(value)) {
      invalid('expected review entries keyed by protocol:namespace');
    }
    const { owner, reviewRef, dataClass, reviewedAt, expiresAt, credentialStatus = 'unknown', reviewStatus = 'unknown' } = value;
    if (!['active', 'revoked', 'not-applicable', 'unknown'].includes(credentialStatus)) invalid('unknown credential status');
    if (!['approved', 'pending', 'retired', 'unknown'].includes(reviewStatus)) invalid('unknown review status');
    metadata[key] = {
      ...(owner !== undefined && { owner: label(owner) }),
      ...(reviewRef !== undefined && { reviewRef: label(reviewRef) }),
      ...(dataClass !== undefined && { dataClass: label(dataClass) }),
      ...(reviewedAt !== undefined && { reviewedAt: timestamp(reviewedAt) }),
      ...(expiresAt !== undefined && { expiresAt: timestamp(expiresAt) }),
      credentialStatus, reviewStatus,
    };
  }
  return { deployment, metadata };
}

type State = { options: FederationInventoryOptions; plan?: FederationInventoryReport; report?: FederationInventoryReport };
const recorders = new WeakMap<FederationInventory, State>();
const observation = Symbol('federation inventory');
type ObservedSource = FederationSource & { [observation]?: FederationInventorySource };

/** Attach to FederationOptions.inventory. Retain the recorder if startup fails. */
export function createFederationInventory(options: FederationInventoryOptions): FederationInventory {
  const state: State = { options: reviewOptions(options) };
  const read = (mode: 'report' | 'plan' = 'report') => state[mode] ?? invalid('no validated startup has been recorded');
  const recorder: FederationInventory = Object.freeze({
    plan: () => structuredClone(read('plan')),
    snapshot: () => structuredClone(read()),
    summary() {
      const { status, sources } = read();
      const count = (value: FederationInventorySource['status']) => sources.filter(s => s.status === value).length;
      return { status, configured: sources.length, imported: count('imported'), failed: count('failed'), disabled: count('disabled') };
    },
  });
  recorders.set(recorder, state);
  return recorder;
}

function mcpOperation(source: FederatedMcp, name: string, options: GatewayOptions): FederationInventoryOperation {
  const policy = source.tools[name];
  const localName = source.namespace + '__' + name;
  const require = options.approvals?.require;
  const { title, ...hints } = policy.annotations ?? {};
  return {
    remoteName: name, localName, access: policy.public ? 'public' : 'scoped', scopes: scopes(policy.scopes),
    approval: policy.requiresApproval || (Array.isArray(require) && (require.includes('*') || require.includes(localName)))
      ? 'required' : typeof require === 'function' ? 'conditional' : 'not-required',
    ...(policy.annotations && { annotations: hints }),
    ...(title !== undefined && { titleFingerprint: digest(title) }),
  };
}

/** Called only on validated, detached source copies, before the first switch read. */
export function beginInventory(
  recorder: FederationInventory, options: GatewayOptions, sources: FederatedMcp[], peers: FederatedA2A[],
  { origins, enabled }: { origins?: ReadonlySet<string>; enabled?: FederationControls['enabled'] },
): FederationInventoryReport {
  const state = recorders.get(recorder);
  if (!state || state.report) invalid('use a new recorder for each startup attempt');
  const { deployment, metadata } = state.options;
  const records: FederationInventorySource[] = [];
  function add(source: FederationSource, protocol: Protocol, configuredProtocol: string,
    operations: FederationInventoryOperation[], card?: string) {
    const target = new URL(source.url).href;
    const record: FederationInventorySource = {
      protocol, namespace: source.namespace,
      metadata: metadata?.[protocol + ':' + source.namespace] ?? { credentialStatus: 'unknown', reviewStatus: 'unknown' },
      status: 'configured', configuredProtocol, observedProtocol: null, protocolEvidence: 'unknown', reportedVersion: null,
      destinationFingerprint: digest(JSON.stringify([target, card ?? null])), contractFingerprint: null,
      transport: origins ? 'restricted-https' : source.fetch ? 'custom' : 'default',
      switchMode: enabled === undefined ? 'unconfigured' : typeof enabled === 'function' ? 'dynamic' : enabled ? 'enabled' : 'disabled',
      serviceHeaders: !!source.headers, authenticationRequired: !!options.auth?.required,
      gatewayScopes: protocol === 'a2a' ? scopes(options.a2a?.scopes) : [],
      operations, lastSwitch: null, lastExchange: null,
    };
    // The enumerable symbol follows private A2A route copies, never public cards.
    Object.assign(source, { [observation]: record });
    records.push(record);
  }
  for (const source of sources) {
    add(source, 'mcp', source.protocolVersion ?? '2025-11-25',
      Object.keys(source.tools).sort().map(name => mcpOperation(source, name, options)));
  }
  for (const peer of peers) {
    add(peer, 'a2a', peer.version ?? '0.3', [...peer.skills].sort().map(name => ({
      remoteName: identifier(name), localName: identifier(peer.namespace + '__' + name),
      access: peer.public ? 'public' : 'scoped', scopes: scopes(peer.scopes), approval: 'not-applicable',
    })), new URL(peer.cardUrl ?? '/.well-known/agent-card.json', peer.url).href);
  }
  state.report = {
    kind: 'agentgate-federation-inventory', schemaVersion: 1, agentgate: VERSION, deployment, capturedAt: now(),
    status: 'initializing', sources: records,
  };
  state.plan = structuredClone({ ...state.report, status: 'planned' });
  return state.report;
}

export function finishInventory(report: FederationInventoryReport | undefined, status: 'ready' | 'disabled' | 'failed') {
  if (!report) return;
  report.status = status;
  for (const record of report.sources) {
    if (record.status === 'configured') {
      record.status = status === 'ready' ? 'imported' : status === 'disabled' ? 'disabled' : 'not-imported';
    }
  }
}

export function observeSwitch(source: ObservedSource, outcome: SwitchObservation['outcome']) {
  const record = source[observation];
  if (record) record.lastSwitch = { outcome, at: now() };
}

export function observeExchange(source: ObservedSource, operation: string, outcome: FederationEvent['outcome'], start: number) {
  const record = source[observation];
  if (record && operation !== 'startup') {
    record.lastExchange = { operation, outcome, durationMs: Math.max(0, Date.now() - start), at: now() };
  }
}

export function discoveryFailed(source: ObservedSource) {
  const record = source[observation];
  if (record) record.status = 'failed';
}

export function observeVersion(source: ObservedSource, protocol: unknown, version: unknown, negotiated = false) {
  const record = source[observation];
  if (!record) return;
  if (typeof protocol === 'string' && /^\d[\d.-]{0,23}$/.test(protocol)) {
    record.observedProtocol = protocol;
    record.protocolEvidence = negotiated ? 'negotiated' : 'advertised';
  }
  if (typeof version === 'string' && version.length <= 64 && /^v?\d+(?:\.\d+){0,3}(?:[-+][\w.+-]+)?$/.test(version)) {
    record.reportedVersion = version;
  }
}

// An unusually deep descriptor is unknown evidence. It must not break an
// otherwise successful import or compare equal to another unknown contract.
export function observeContract(source: ObservedSource, selected: McpTool[] | AgentSkill[]) {
  const record = source[observation];
  if (!record) return;
  try {
    const contracts = selected.map(item => 'inputSchema' in item
      ? JSON.stringify([item.name, item.title, item.description, canonical(item.inputSchema, 'schema'),
        item.outputSchema && canonical(item.outputSchema, 'schema')])
      : JSON.stringify([item.id, item.name, item.description, item.tags]));
    record.contractFingerprint = digest(JSON.stringify(contracts.sort()));
  } catch { record.contractFingerprint = null; }
}

type Change = 'added' | 'removed' | 'destination' | 'selection' | 'access' | 'approval' | 'annotations' |
  'transport' | 'switch' | 'protocol' | 'contract' | 'version' | 'metadata' | 'availability';

export interface FederationInventoryDiff {
  /** Plan comparisons cover declarations only. Imports also compare observed contracts. */
  coverage: 'plan' | 'imports';
  incomplete: boolean;
  reviewRequired: boolean;
  changes: Array<{
    protocol: Protocol;
    namespace: string;
    fields: Change[];
    addedOperations: string[];
    removedOperations: string[];
  }>;
}

function index(report: FederationInventoryReport) {
  if (report?.kind !== 'agentgate-federation-inventory' || report.schemaVersion !== 1 ||
      !Array.isArray(report.sources) || !['planned', 'initializing', 'ready', 'failed', 'disabled'].includes(report.status)) {
    invalid('unsupported snapshot');
  }
  label(report.deployment);
  const result = new Map<string, FederationInventorySource>();
  for (const source of report.sources) {
    const key = source.protocol + ':' + source.namespace;
    if (result.has(key) || !/^(mcp|a2a):[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(key) ||
        !/^sha256:[0-9a-f]{64}$/.test(source.destinationFingerprint) ||
        !Array.isArray(source.operations) || !source.operations.length ||
        new Set(source.operations.map(o => o.localName)).size !== source.operations.length) invalid('invalid source or selection');
    result.set(key, source);
  }
  return result;
}

function incomplete(report: FederationInventoryReport) {
  if (report.status === 'planned') return report.sources.some(s => s.status !== 'configured');
  return report.status !== 'ready' || report.sources.some(s =>
    s.status !== 'imported' || !/^sha256:[0-9a-f]{64}$/.test(s.contractFingerprint ?? ''));
}

/** Compare private snapshots for one deployment. Observations and timestamps do not authorize dispatch. */
export function compareFederationInventories(
  approved: FederationInventoryReport, candidate: FederationInventoryReport,
): FederationInventoryDiff {
  const before = index(approved), after = index(candidate);
  if (approved.deployment !== candidate.deployment) invalid('deployment mismatch');
  const coverage = approved.status === 'planned' || candidate.status === 'planned' ? 'plan' : 'imports';
  const changes: FederationInventoryDiff['changes'] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(key), b = after.get(key);
    const { protocol, namespace } = (a ?? b)!;
    const prev = new Map(a?.operations.map(op => [op.localName, op]));
    const next = new Map(b?.operations.map(op => [op.localName, op]));
    const addedOperations = [...next.keys()].filter(name => !prev.has(name)).sort();
    const removedOperations = [...prev.keys()].filter(name => !next.has(name)).sort();
    const fields = new Set<Change>();
    function compare(field: Change, x: unknown, y: unknown) {
      if (canonical(x ?? null, 'data') !== canonical(y ?? null, 'data')) fields.add(field);
    }
    if (!a || !b) fields.add(a ? 'removed' : 'added');
    else {
      compare('destination', a.destinationFingerprint, b.destinationFingerprint);
      if (addedOperations.length || removedOperations.length) fields.add('selection');
      compare('access', [a.authenticationRequired, a.gatewayScopes], [b.authenticationRequired, b.gatewayScopes]);
      for (const name of [...prev.keys()].sort()) {
        const old = prev.get(name)!, current = next.get(name);
        if (!current) continue;
        compare('selection', old.remoteName, current.remoteName);
        compare('access', [old.access, old.scopes], [current.access, current.scopes]);
        compare('approval', old.approval, current.approval);
        compare('annotations', [old.annotations ?? null, old.titleFingerprint ?? null],
          [current.annotations ?? null, current.titleFingerprint ?? null]);
      }
      compare('transport', [a.transport, a.serviceHeaders], [b.transport, b.serviceHeaders]);
      compare('switch', a.switchMode, b.switchMode);
      compare('protocol', a.configuredProtocol, b.configuredProtocol);
      if (coverage === 'imports') {
        compare('availability', a.status, b.status);
        compare('protocol', [a.observedProtocol, a.protocolEvidence], [b.observedProtocol, b.protocolEvidence]);
        compare('contract', a.contractFingerprint, b.contractFingerprint);
        compare('version', a.reportedVersion, b.reportedVersion);
      }
      compare('metadata', a.metadata, b.metadata);
    }
    if (fields.size) changes.push({ protocol, namespace, fields: [...fields], addedOperations, removedOperations });
  }
  const partial = incomplete(approved) || incomplete(candidate);
  return { coverage, incomplete: partial, changes,
    reviewRequired: partial || changes.some(change => change.fields.some(field => field !== 'metadata')) };
}
