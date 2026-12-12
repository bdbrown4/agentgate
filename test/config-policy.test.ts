import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway, ConfigurationError } from '../src/index.ts';

const site = { name: 'Test', url: 'https://test.example' };
const ok = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });
const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: name,
  inputSchema: { type: 'object' },
  handler: ok,
  ...extra,
});
const isConfigError = (pattern: RegExp) => (err: unknown) =>
  err instanceof ConfigurationError && pattern.test((err as Error).message);

test('explicit policy: a tool with neither public nor scopes fails at construction', () => {
  assert.throws(
    () => createAgentGateway({ site, access: { requireExplicitPolicy: true }, mcp: { tools: [tool('mystery')] } }),
    isConfigError(/"mystery".*public: true.*scopes?/),
  );
});

test('explicit policy: public tools and scoped tools pass', () => {
  const gateway = createAgentGateway({
    site,
    access: { requireExplicitPolicy: true },
    auth: { keys: [{ key: 'k1', scopes: ['orders:read'] }] },
    mcp: { tools: [tool('search', { public: true }), tool('orders', { scopes: ['orders:read'] })] },
  });
  assert.equal(gateway.registry.tools.size, 2);
});

test('explicit policy: a late-registered tool is checked too', () => {
  const gateway = createAgentGateway({ site, access: { requireExplicitPolicy: true } });
  assert.throws(
    () => gateway.use({ name: 'p', setup: (api) => api.tool(tool('late') as any) }),
    isConfigError(/"late"/),
  );
});

test('a scoped tool without an identity source fails', () => {
  assert.throws(
    () => createAgentGateway({ site, auth: {}, mcp: { tools: [tool('orders', { scopes: ['orders:read'] })] } }),
    isConfigError(/identity source.*auth\.keys.*verify.*authenticators.*oauth/),
  );
});

test('auth.required without an identity source fails', () => {
  assert.throws(
    () => createAgentGateway({ site, auth: { required: true } }),
    isConfigError(/identity source/),
  );
});

test('a custom verifier counts as an identity source', () => {
  const gateway = createAgentGateway({
    site,
    auth: { required: true, verify: () => ({ id: 'user:1', name: 'u', scopes: [], anonymous: false }) },
    mcp: { tools: [tool('orders', { scopes: ['orders:read'] })] },
  });
  assert.ok(gateway);
});

test('an approval-gated tool without an approval service fails', () => {
  assert.throws(
    () => createAgentGateway({ site, mcp: { tools: [tool('refund', { requiresApproval: true })] } }),
    isConfigError(/"refund".*approval service.*approvals/),
  );
});

test('an approval-gated tool with approvals configured is fine', () => {
  const gateway = createAgentGateway({ site, approvals: {}, mcp: { tools: [tool('refund', { requiresApproval: true })] } });
  assert.ok(gateway.approvals);
});

test('a late-registered approval-gated tool without a service fails', () => {
  const gateway = createAgentGateway({ site });
  assert.throws(
    () => gateway.use({ name: 'p', setup: (api) => api.tool(tool('late-refund', { requiresApproval: true }) as any) }),
    isConfigError(/"late-refund".*approval/),
  );
});
