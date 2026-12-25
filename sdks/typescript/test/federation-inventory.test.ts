import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentGateway } from '../src/gateway.ts';
import {
  compareFederationInventories, createFederatedGateway, createFederationInventory, planFederation,
  type FederationInventoryReport,
} from '../src/federation/index.ts';

const site = { name: 'Store', url: 'https://store.example' };
const origin = 'https://private.example';
const review = { deployment: 'store-prod', metadata: {
  'mcp:stock': { owner: 'Operations', reviewRef: 'PR-42', reviewStatus: 'approved' as const,
    reviewedAt: '2026-12-19T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', dataClass: 'internal' },
} };
const local = { site, auth: { keys: [{ key: 'private-local-key', scopes: ['stock:read', 'plan:write'] }] } };
const stock = {
  namespace: 'stock', url: origin + '/mcp', protocolVersion: '2026-07-28' as const,
  tools: { lookup: { public: true, annotations: { readOnlyHint: true } } },
};
const planner = { namespace: 'planner', url: origin + '/a2a', version: '1.0' as const,
  skills: ['plan'], scopes: ['plan:write'] };

// Real gateway, isolated in memory. Count every HTTP exchange and callback.
function fixture(type = 'string', required = ['sku', 'size']) {
  const counts = { network: 0, switches: 0, credentials: 0, executions: 0 };
  const peer = createAgentGateway({
    site: { name: 'Supplier', url: origin },
    mcp: { tools: [{
      name: 'lookup', public: true, description: 'private-description',
      inputSchema: { type: 'object', properties: { sku: { type }, size: { type: 'integer' } }, required },
      handler() { counts.executions++; return { content: [{ type: 'text', text: 'private-result' }] }; },
    }] },
    a2a: { public: true, skills: [{ id: 'plan', name: 'Plan', description: 'private-description' }] },
  });
  let enabled = true;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    counts.network++;
    return peer.handle(new Request(String(url), init));
  };
  const headers = () => { counts.credentials++; return { 'x-service': 'private-credential' }; };
  const controls = { enabled() { counts.switches++; return enabled; } };
  return { counts, pause() { enabled = false; }, fetch, controls,
    federation: { controls, mcp: [{ ...stock, fetch, headers }], a2a: [{ ...planner, fetch, headers }] } };
}

test('planning validates imports offline without running credentials, transport, switch or approval callbacks', () => {
  const { counts, federation } = fixture();
  let approvals = 0;
  const plan = planFederation({ ...local, approvals: { require() { approvals++; return true; } } }, federation, review);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.sources[0].operations[0].approval, 'conditional');
  assert.equal(plan.sources[0].status, 'configured');
  assert.equal(plan.sources[1].contractFingerprint, null);
  assert.equal(plan.sources[1].lastSwitch, null);
  assert.throws(() => planFederation(local, { ...federation, a2a: [{ ...planner, scopes: [] }] }, review), /scopes/);
  assert.throws(() => planFederation(local, { ...federation, controls: { allowedOrigins: [] } }, review), /not allowed/);
  assert.deepEqual(counts, { network: 0, switches: 0, credentials: 0, executions: 0 });
  assert.equal(approvals, 0);
  assert.throws(() => createFederationInventory({ deployment: origin }), /labels/);
  assert.throws(() => createFederationInventory({ ...review, metadata: {
    'mcp:stock': { reviewedAt: '2027-02-30T00:00:00Z' },
  } }), /timestamp/);
});

test('private discovery records exactly the selected MCP and scoped A2A imports with zero extra traffic', async () => {
  const { counts, federation, pause } = fixture();
  const inventory = createFederationInventory(review);
  const plan = planFederation(local, federation, review);
  const pending = createFederatedGateway(local, { ...federation, inventory });
  assert.equal(inventory.snapshot().status, 'initializing');
  const gateway = await pending;
  const before = { ...counts };
  assert.equal(before.network, 3);
  assert.equal(before.credentials, 3);
  assert.equal(before.executions, 0);
  const report = inventory.snapshot();
  const recordedPlan = inventory.plan();
  assert.deepEqual(recordedPlan, { ...plan, capturedAt: report.capturedAt });
  recordedPlan.sources.length = 0;
  assert.equal(inventory.plan().sources.length, 2);
  const [mcp, a2a] = report.sources;
  assert.deepEqual(inventory.summary(), { status: 'ready', configured: 2, imported: 2, failed: 0, disabled: 0 });
  assert.equal(mcp.observedProtocol, stock.protocolVersion);
  assert.equal(mcp.protocolEvidence, 'advertised');
  assert.ok(mcp.reportedVersion);
  assert.equal(mcp.lastExchange?.operation, 'tools/list');
  assert.equal(mcp.lastSwitch?.outcome, 'allowed');
  assert.equal(mcp.metadata.reviewStatus, 'approved');
  assert.equal(mcp.metadata.credentialStatus, 'unknown');
  assert.deepEqual(mcp.operations[0].annotations, { readOnlyHint: true });
  assert.equal(a2a.observedProtocol, '1.0');
  assert.equal(a2a.operations[0].localName, 'planner__plan');
  assert.deepEqual(a2a.operations[0].scopes, ['plan:write']);
  assert.equal(a2a.lastExchange?.operation, 'card');
  assert.equal(gateway.registry.skills.has('planner__plan'), false);
  assert.equal(a2a.metadata.reviewStatus, 'unknown');
  for (const source of [mcp, a2a]) {
    assert.match(source.contractFingerprint!, /^sha256:[a-f0-9]{64}$/);
    assert.match(source.destinationFingerprint, /^sha256:[a-f0-9]{64}$/);
  }
  assert.doesNotMatch(JSON.stringify(report), /private|https?:|sku|x-service/);
  assert.doesNotMatch(JSON.stringify(inventory.summary()), /planner|stock|:write|sha256|PR-42/);
  assert.deepEqual(compareFederationInventories(plan, report),
    { coverage: 'plan', incomplete: false, reviewRequired: false, changes: [] });
  const copy = inventory.snapshot();
  copy.sources[1].operations[0].scopes.length = 0;
  copy.sources[0].metadata.owner = 'Changed';
  pause();
  assert.deepEqual(inventory.snapshot(), report);
  assert.deepEqual(counts, before);
  const call = await gateway.handle(new Request(site.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'stock__lookup', arguments: { sku: 'private-sku', size: 1 } } }),
  }));
  assert.ok((await call.json()).result.isError);
  const paused = inventory.snapshot();
  assert.equal(paused.sources[0].status, 'imported');
  assert.equal(paused.sources[0].lastSwitch?.outcome, 'blocked');
  assert.equal(paused.sources[0].lastExchange?.outcome, 'blocked');
  assert.equal(paused.sources[0].metadata.credentialStatus, 'unknown');
  assert.equal(counts.network, before.network);
  assert.equal(counts.credentials, before.credentials);
  assert.equal(compareFederationInventories(report, paused).reviewRequired, false);
  assert.doesNotMatch(JSON.stringify(paused), /private-sku/);
  await assert.rejects(createFederatedGateway(local, { ...federation, inventory }), /new recorder/);
});

test('disabled and failed attempts remain visible after a local-only fallback', async () => {
  const { counts, federation, pause } = fixture();
  pause();
  const disabled = createFederationInventory(review);
  const gateway = await createFederatedGateway(local, { ...federation, inventory: disabled });
  assert.deepEqual(gateway.tools.list(), []);
  assert.deepEqual(disabled.summary(), { status: 'disabled', configured: 2, imported: 0, failed: 0, disabled: 2 });
  assert.equal(disabled.snapshot().sources[0].lastExchange, null);
  assert.equal(disabled.snapshot().sources[1].lastSwitch?.outcome, 'blocked');
  assert.equal(counts.credentials + counts.network, 0);
  const failed = createFederationInventory(review);
  const broken = { ...stock, fetch: async () => { throw Error('private-failure'); } };
  await assert.rejects(createFederatedGateway(local, { mcp: [broken], inventory: failed }), /Federation request failed/);
  const fallback = createFederationInventory(review);
  await createFederatedGateway(local, { inventory: fallback });
  assert.deepEqual(fallback.summary(), { status: 'ready', configured: 0, imported: 0, failed: 0, disabled: 0 });
  assert.equal(failed.snapshot().status, 'failed');
  assert.equal(failed.plan().sources[0].status, 'configured');
  assert.equal(failed.plan().sources[0].lastExchange, null);
  assert.equal(failed.snapshot().sources[0].status, 'failed');
  assert.equal(failed.snapshot().sources[0].lastExchange?.outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(failed.snapshot()), /private/);
  assert.equal(compareFederationInventories(failed.snapshot(), failed.snapshot()).incomplete, true);
  assert.equal(compareFederationInventories(disabled.snapshot(), fallback.snapshot()).reviewRequired, true);
});

test('legacy negotiation and missing selections are distinct from exchange outcomes', async () => {
  const { fetch } = fixture();
  const source = { ...stock, fetch, protocolVersion: '2025-11-25' as const };
  const inventory = createFederationInventory(review);
  await createFederatedGateway(local, { mcp: [source], inventory });
  const [legacy] = inventory.snapshot().sources;
  assert.equal(legacy.protocolEvidence, 'negotiated');
  assert.equal(legacy.observedProtocol, '2025-11-25');
  assert.ok(legacy.reportedVersion);
  const failed = createFederationInventory(review);
  const missing = { ...planner, fetch, skills: ['missing'] };
  await assert.rejects(createFederatedGateway(local, { mcp: [source], a2a: [missing], inventory: failed }), /matching skill/);
  const [mcp, a2a] = failed.snapshot().sources;
  assert.equal(mcp.status, 'not-imported');
  assert.equal(a2a.status, 'failed');
  assert.equal(a2a.lastExchange?.outcome, 'ok');
});

test('diff distinguishes changes to the destination, selection, access, approvals and operator metadata', () => {
  const old = planFederation({ ...local, approvals: { require: ['stock__lookup'] } }, {
    mcp: [{ ...stock, tools: { lookup: { scopes: ['stock:read'] } } }], a2a: [planner],
  }, review);
  const next = planFederation(local, { mcp: [{ ...stock, url: origin + '/other?key=private-token',
    tools: { ...stock.tools, reserve: { scopes: ['stock:write'] } } }] }, review);
  const diff = compareFederationInventories(old, next);
  assert.ok(diff.reviewRequired);
  assert.deepEqual(diff.changes, [
    { protocol: 'a2a', namespace: 'planner', fields: ['removed'], addedOperations: [], removedOperations: ['planner__plan'] },
    { protocol: 'mcp', namespace: 'stock', fields: ['destination', 'selection', 'access', 'approval', 'annotations'],
      addedOperations: ['stock__reserve'], removedOperations: [] },
  ]);
  assert.doesNotMatch(JSON.stringify([next, diff]), /private-token/);
  const renamed = structuredClone(old);
  renamed.sources[0].metadata.reviewRef = 'PR-43';
  const metadata = compareFederationInventories(old, renamed);
  assert.equal(metadata.reviewRequired, false);
  assert.deepEqual(metadata.changes[0].fields, ['metadata']);
  assert.throws(() => compareFederationInventories(old, { ...next, deployment: 'other' }), /deployment mismatch/);
  assert.throws(() => compareFederationInventories(old, { ...next, sources: [...next.sources, ...next.sources] }), /invalid source/);
});

test('import comparisons use normalized contracts and ignore runtime observations after JSON round trip', async () => {
  async function snapshot(type: string, required?: string[]) {
    const inventory = createFederationInventory(review);
    const { federation } = fixture(type, required);
    await createFederatedGateway(local, { ...federation, inventory });
    return inventory.snapshot();
  }
  const previous: FederationInventoryReport = JSON.parse(JSON.stringify(await snapshot('string')));
  previous.capturedAt = '2026-01-01T00:00:00Z';
  previous.sources.reverse();
  previous.sources[0].lastExchange = null;
  const same = await snapshot('string', ['size', 'sku']);
  assert.deepEqual(compareFederationInventories(previous, same),
    { coverage: 'imports', incomplete: false, reviewRequired: false, changes: [] });
  const changed = compareFederationInventories(previous, await snapshot('integer'));
  assert.equal(changed.reviewRequired, true);
  assert.deepEqual(changed.changes[0].fields, ['contract']);
  same.sources[0].contractFingerprint = null;
  assert.equal(compareFederationInventories(same, same).incomplete, true);
});
