import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway } from '../src/index.ts';
import {
  buildGovernanceReport, compareGovernanceReports, createGovernanceCounter, summarizeGovernanceReport,
  type GovernanceDeclaration,
} from '../src/governance.ts';

const site = { name: 'Confidential', url: 'https://confidential.example' };
const metadata = { deployment: 'shop-private', release: 'build-private' };
const inputSchema = { type: 'object' as const };
const auth = { keys: [{ key: 'confidential-key', name: 'confidential-user', scopes: ['*'] }] };
const handler = (): never => { throw new Error('must not run'); };
const tool = { name: 'staff_refund', inputSchema, scopes: ['staff:write', 'staff:read'], handler };
const open = { name: 'preview', inputSchema, public: true, handler };
const declaration: GovernanceDeclaration = {
  tool: 'preview', effect: 'write', consent: 'external', testRef: 'preview-private',
};

test('capture includes private and late policy without invoking any application code', () => {
  let calls = 0;
  const unused = (): never => { calls++; throw new Error('unexpected callback'); };
  const gateway = createAgentGateway({
    site, auth: { ...auth, required: true, verify: unused },
    approvals: {
      require: unused, authenticateApprover: unused, onRequest: unused,
      separateRequester: true, csrfSecret: 'confidential-secret', path: '/confidential-approval',
    },
    hooks: { beforeToolCall: unused, afterToolCall: unused }, onEvent: unused,
    rateLimit: { max: 50, trustProxy: true }, cors: { origins: ['https://confidential.example'] },
    mcp: {
      tools: [{ ...open, title: 'confidential title', description: 'confidential description', handler: unused }],
      resources: [{ name: 'confidential', uri: 'app://confidential?token=value', read: unused }],
      prompts: [{ name: 'staff_prompt', scopes: ['staff:read'], get: unused }],
    },
    a2a: { scopes: ['staff:chat'], onMessage: unused },
  });
  gateway.use({
    name: 'private-plugin', namespace: 'payments',
    setup(api) {
      api.tool({ ...tool, handler: unused, requiresApproval: true });
      api.skill({ id: 'plan', name: 'confidential', description: 'confidential' });
    },
  });
  const report = buildGovernanceReport(gateway, { ...metadata, declarations: [declaration] });
  const { policy } = report;
  assert.equal(calls, 0);
  assert.deepEqual(policy.tools.map(t => [t.name, t.owner, t.access, t.approval]), [
    ['payments__staff_refund', 'private-plugin', 'scoped', 'required'],
    ['preview', 'config', 'public', 'conditional'],
  ]);
  assert.match(policy.tools[1].titleDigest!, /^#[a-f0-9]{64}$/);
  assert.deepEqual(policy.tools[0].scopes, ['staff:read', 'staff:write']);
  assert.equal(policy.approvals?.require, 'dynamic');
  assert.equal(policy.approvals?.separateRequester, true);
  assert.equal(policy.approvals?.authenticateApprover, true);
  assert.equal(policy.quota?.windowMs, 60_000);
  assert.equal(policy.quota?.max, 50);
  assert.equal(policy.authentication.required, true);
  assert.deepEqual(policy.transport.a2aScopes, ['staff:chat']);
  assert.equal(policy.skills[0].owner, 'private-plugin');
  assert.equal(report.activity, null);
  assert.equal(report.limitations.dynamicRules, 'unevaluated');
  assert.equal(report.limitations.businessEffects, 'unverified');
  assert.doesNotMatch(JSON.stringify(report), /confidential|token=value/i);
  const summary = summarizeGovernanceReport(report);
  assert.deepEqual(summary.resources, { total: 1, scoped: 0 });
  assert.deepEqual(summary.prompts, { total: 1, scoped: 1 });
  assert.deepEqual(summary.tools, { total: 2, public: 1, scoped: 1, legacy: 0, approvalRequired: 1, conditional: 1 });
  assert.doesNotMatch(JSON.stringify(summary), /private|staff|preview|refund|#[a-f0-9]/);
});

test('comparison detects approval removal, scope changes and opening a tool with constant counts', () => {
  const capture = (requiresApproval: boolean, scopes?: string[]) => buildGovernanceReport(
    createAgentGateway({
      site, auth, approvals: {},
      mcp: { tools: [{ ...tool, scopes, public: !scopes, requiresApproval }, open] },
    }), metadata);
  const before = capture(true, tool.scopes);
  const removed = compareGovernanceReports(before, capture(false, tool.scopes));
  assert.equal(removed.ok, false);
  assert.deepEqual(removed.changes, [
    { area: 'tools', field: 'requiresApproval', count: 1 }, { area: 'tools', field: 'approval', count: 1 },
  ]);
  assert.deepEqual(compareGovernanceReports(before, capture(true, ['staff:read'])).changes,
    [{ area: 'tools', field: 'scopes', count: 1 }]);
  const change = compareGovernanceReports(before, capture(false));
  assert.ok(change.changes.some(c => c.field === 'access'));
  assert.doesNotMatch(JSON.stringify(change), /private|staff|preview|refund/);
});

test('offline comparisons key by identity, ignore harmless ordering, and retain application assertions', () => {
  const gateway = createAgentGateway({
    site, auth, approvals: { require: ['preview'] },
    mcp: {
      tools: [tool, open], resources: [{ uri: 'demo://private', name: 'policy', read: handler }],
      prompts: [{ name: 'summary', scopes: ['staff:read'], get: handler }],
    },
  });
  const before = buildGovernanceReport(gateway, { ...metadata, declarations: [declaration] });
  const after = structuredClone(before);
  after.release = 'build-two';
  after.activity = createGovernanceCounter().snapshot();
  after.policy.tools.reverse();
  after.policy.tools[0].scopes.reverse();
  const reordered = Object.fromEntries(Object.entries(after).reverse());
  assert.equal(compareGovernanceReports(before, reordered).ok, true);
  after.policy.tools[0].scopes = ['different'];
  after.policy.resources[0].scopes = ['staff:read'];
  after.policy.prompts[0].scopes = [];
  after.declarations[0].consent = 'application';
  assert.deepEqual(compareGovernanceReports(before, reordered).changes, [
    { area: 'tools', field: 'scopes', count: 1 }, { area: 'prompts', field: 'scopes', count: 1 },
    { area: 'resources', field: 'scopes', count: 1 }, { area: 'declarations', field: 'consent', count: 1 },
  ]);
});

test('registration snapshots flag changed declarations even in identical inconsistent exports', () => {
  const gateway = createAgentGateway({
    site, auth, approvals: { require: ['*'] }, access: { requireExplicitPolicy: false },
    mcp: {
      tools: [{ ...tool, requiresApproval: true }, { name: 'old', inputSchema, handler }],
      prompts: [{ name: 'staff', scopes: ['staff:read'], get: handler }],
    },
  });
  const before = buildGovernanceReport(gateway, metadata);
  assert.equal(before.policy.tools[0].access, 'legacy');
  assert.equal(before.policy.tools[0].approval, 'required');
  const changed = gateway.registry.tools.get(tool.name)!;
  changed.scopes = [];
  changed.requiresApproval = false;
  gateway.registry.prompts.get('staff')!.scopes = undefined;
  const report = buildGovernanceReport(gateway, metadata);
  assert.equal(report.policy.tools[1].consistent, false);
  assert.equal(report.policy.tools[1].requiresApproval, true);
  assert.deepEqual(report.policy.tools[1].scopes, ['staff:read', 'staff:write']);
  assert.equal(before.policy.tools[1].consistent, true);
  assert.equal(summarizeGovernanceReport(report).inconsistent, 2);
  assert.equal(compareGovernanceReports(report, report).ok, false);
});

test('equal totals do not hide replacements, and current declarations cannot erase registered access', () => {
  const gateway = createAgentGateway({ site, auth, mcp: { tools: [{ ...tool }, { ...open }] } });
  const before = buildGovernanceReport(gateway, metadata);
  gateway.registry.tools.get(tool.name)!.scopes = ['staff:read', 'staff:read'];
  gateway.registry.tools.get(open.name)!.public = false;
  const modified = buildGovernanceReport(gateway, metadata);
  assert.equal(summarizeGovernanceReport(modified).inconsistent, 2);
  assert.deepEqual(modified.policy.tools[1].scopes, ['staff:read', 'staff:write']);
  const candidate = structuredClone(before);
  for (const row of candidate.policy.tools) row.name += '_new';
  assert.deepEqual(compareGovernanceReports(before, candidate).changes, [
    { area: 'tools', field: 'removed', count: 2 }, { area: 'tools', field: 'added', count: 2 },
  ]);
});

test('optional activity contains bounded counts only and distinguishes missing coverage from zero', () => {
  const counter = createGovernanceCounter();
  const gateway = createAgentGateway({ site, onEvent: counter.onEvent });
  assert.equal(buildGovernanceReport(gateway, metadata).activity, null);
  const zero = counter.snapshot();
  for (const type of ['request', 'tool_call', 'approval', 'tool_call', 'a2a_message'] as const) {
    counter.onEvent({ type, ok: true, ts: 'confidential', path: '/confidential', approvalId: 'confidential' });
  }
  const report = buildGovernanceReport(gateway, { ...metadata, activity: counter.snapshot() });
  assert.equal(zero.counts.request, 0);
  assert.equal(report.activity?.coverage, 'single-worker');
  assert.deepEqual(report.activity?.counts, { request: 1, tool_call: 2, approval: 1, a2a_message: 1 });
  assert.doesNotMatch(JSON.stringify(report), /confidential/i);
  assert.throws(() => buildGovernanceReport(gateway, {
    ...metadata, activity: { ...zero, counts: { ...zero.counts, request: -1 } },
  }));
});

test('reject incomplete, duplicate, mismatched, or extended evidence without echoing values', () => {
  const original = buildGovernanceReport(createAgentGateway({ site, mcp: { tools: [open] } }), metadata);
  assert.throws(() => compareGovernanceReports(original, { ...original, deployment: 'other' }), /deployment/);
  const row = original.policy.tools[0];
  const bad = (tools: unknown) => ({ ...original, policy: { ...original.policy, tools } });
  for (const input of [
    null, { ...original, schemaVersion: 2 }, { ...original, policy: undefined },
    bad([row, row]), bad([{ ...row, secret: 'private' }]), bad([{ ...row, scopes: ['private'] }]),
    { ...original, declarations: [{ ...declaration, tool: 'missing' }] },
    { ...original, limitations: { ...original.limitations, secret: 'private' } },
    { ...original, get activity() { throw new Error('private getter ran'); } },
  ]) {
    assert.throws(() => summarizeGovernanceReport(input), /Invalid AgentGate governance report/);
    assert.throws(() => compareGovernanceReports(original, input), /Invalid AgentGate governance report/);
  }
});
