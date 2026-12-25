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

test('explicit tool policies are the default with or without an access block', () => {
  for (const access of [undefined, {}, { requireExplicitPolicy: true }]) {
    for (const extra of [{}, { scopes: [] }, { public: false }, { public: 'true' }]) {
      assert.throws(
        () => createAgentGateway({ site, access, mcp: { tools: [tool('mystery', extra)] } }),
        isConfigError(/"mystery".*public: true.*scopes?.*requireExplicitPolicy: false/),
      );
    }
  }
});

test('invalid scope declarations fail before registration even in v2 compatibility mode', () => {
  for (const access of [undefined, { requireExplicitPolicy: false }]) {
    for (const scopes of [[''], ['orders', '  '], 'orders', [7], new Array(1)]) {
      assert.throws(
        () => createAgentGateway({ site, access, mcp: { tools: [tool('orders', { scopes })] } }),
        isConfigError(/"orders".*scopes.*non-empty strings/),
      );
    }
  }
});

test('v2 compatibility accepts undeclared tools at startup and later', () => {
  const gateway = createAgentGateway({
    site, access: { requireExplicitPolicy: false }, mcp: { tools: [tool('legacy')] },
  });
  gateway.use({ name: 'plugin', setup: api => api.tool(tool('late')) });
  assert.deepEqual(gateway.tools.list().map(t => t.name), ['legacy', 'late']);
});

test('explicit policy: public tools and scoped tools pass', () => {
  const gateway = createAgentGateway({
    site,
    auth: { keys: [{ key: 'k1', scopes: ['orders:read'] }] },
    mcp: { tools: [tool('search', { public: true }), tool('orders', { scopes: ['orders:read'] })] },
  });
  assert.equal(gateway.registry.tools.size, 2);
  assert.equal(gateway.options.access?.requireExplicitPolicy, true);
});

test('explicit policy: a late-registered tool is checked too', () => {
  const gateway = createAgentGateway({ site });
  assert.throws(
    () => gateway.use({ name: 'p', namespace: 'p', setup: (api) => api.tool(tool('late')) }),
    isConfigError(/"p__late"/),
  );
  assert.throws(() => gateway.registry.tools.register(tool('direct')), isConfigError(/"direct"/));
  assert.equal(gateway.tools.revision, 0);
});

test('late scoped tools also need an identity source even with v2 compatibility enabled', () => {
  for (const access of [undefined, { requireExplicitPolicy: false }]) {
    const gateway = createAgentGateway({ site, access });
    assert.throws(
      () => gateway.use({ name: 'plugin', setup: api => api.tool(tool('late', { scopes: ['orders'] })) }),
      isConfigError(/"late".*identity source/),
    );
    assert.equal(gateway.registry.tools.size, 0);
  }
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
  const gateway = createAgentGateway({ site, approvals: {}, mcp: { tools: [tool('refund', { public: true, requiresApproval: true })] } });
  assert.ok(gateway.approvals);
});

test('a late-registered approval-gated tool without a service fails', () => {
  const gateway = createAgentGateway({ site });
  assert.throws(
    () => gateway.use({ name: 'p', setup: (api) => api.tool(tool('late-refund', { requiresApproval: true }) as any) }),
    isConfigError(/"late-refund".*approval/),
  );
});
