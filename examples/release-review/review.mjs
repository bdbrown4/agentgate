// Run after npm run build. Only the loopback server is contacted.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { agentNotice, createAgentGateway, nodeHandler } from '@bdbrown4/agentgate';
import { captureBaseline, compareBaseline } from '@bdbrown4/agentgate/baseline';
import { buildGovernanceReport, compareGovernanceReports } from '@bdbrown4/agentgate/governance';
import { compareFederationInventories, planFederation } from '@bdbrown4/agentgate/federation';

let calls = 0;
function handler() {
  calls++;
  throw new Error('A release review must never call a business tool.');
}
const server = createServer();
await once(server.listen(0, '127.0.0.1'), 'listening');
try {
  const url = 'http://127.0.0.1:' + server.address().port;
  const options = {
    site: { name: 'Example shop', url },
    // This fixture authorizes no one. Real deployments supply their own hooks.
    auth: { verify: () => undefined },
    approvals: { authenticateApprover: () => undefined },
  };
  const inputSchema = { type: 'object' };
  function shop(requiresApproval) {
    return createAgentGateway({
      ...options,
      mcp: { tools: [
        { name: 'hours', description: 'Get shop hours', inputSchema, public: true, handler },
        { name: 'refund', description: 'Refund an order', inputSchema,
          scopes: ['orders:write'], requiresApproval, handler },
      ] },
    });
  }
  let current = shop(true);
  let handle = nodeHandler(current);
  server.on('request', (req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      return res.end(agentNotice(current));
    }
    void handle(req, res);
  });

  const review = { deployment: 'shop' };
  const profile = { profile: 'public' };
  const before = buildGovernanceReport(current, { ...review, release: 'r1' });
  const baseline = await captureBaseline(url, profile);
  assert.deepEqual(baseline.tools.map(t => t.name), ['hours']);

  // The candidate removes a human approval on a staff-only tool.
  current = shop(false);
  handle = nodeHandler(current);
  const after = buildGovernanceReport(current, { ...review, release: 'r2' });
  const contract = await compareBaseline(url, baseline, profile);
  assert.equal(contract.status, 'pass', contract.reason);
  console.log('Public MCP contract matches. Only hours is visible.');

  const policy = compareGovernanceReports(before, after);
  assert.equal(policy.ok, false);
  assert.equal(before.policy.tools.find(t => t.name === 'refund').approval, 'required');
  assert.equal(after.policy.tools.find(t => t.name === 'refund').approval, 'none');
  console.log('Private policy requires review. Refunds lost mandatory approval.');

  // Review a second change before creating any connection to the supplier.
  const plan = tools => planFederation(options, {
    mcp: [{ namespace: 'stock', url: 'https://supplier.example/mcp', tools }],
  }, review);
  const lookup = { public: true };
  const reserve = { scopes: ['orders:write'], requiresApproval: true };
  const imports = compareFederationInventories(plan({ lookup }), plan({ lookup, reserve }));
  assert.equal(imports.reviewRequired, true);
  assert.equal(imports.changes[0].addedOperations.length, 1);
  console.log('Federation plan requires review. A reservation tool was added.');
  assert.equal(calls, 0);
  console.log('Business tool calls: 0');
} finally {
  await new Promise(resolve => server.close(resolve));
}
