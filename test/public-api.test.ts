import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentGateway, defineConfig, catalogLinkTag, agentRobotsTxt, webMcpScript,
  expressMiddleware, nextHandlers, nodeHandler,
} from '../src/index.ts';

test('the public API is importable and builds a working gateway', async () => {
  const gateway = createAgentGateway(defineConfig({ site: { name: 'X Co', url: 'https://x.example' } }));
  const res = await gateway.handle(new Request('http://localhost/health'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, name: 'X Co' });
  for (const fn of [catalogLinkTag, agentRobotsTxt, webMcpScript, expressMiddleware, nextHandlers, nodeHandler]) {
    assert.equal(typeof fn, 'function');
  }
});
