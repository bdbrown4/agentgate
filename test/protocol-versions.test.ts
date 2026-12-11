import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { MCP_DEFAULT_VERSION } from '../src/surfaces/mcp.ts';

const init = async (gateway: ReturnType<typeof createAgentGateway>, protocolVersion: string) => {
  const res = await gateway.handle(new Request('https://test.example/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  }));
  const body = await res.json() as any;
  return body.result.protocolVersion as string;
};

const makeGateway = (mcp: Record<string, unknown> = {}) => createAgentGateway({
  site: { name: 'Versions Inc', url: 'https://test.example' },
  auth: { keys: [{ key: 'secret-key', name: 'ben' }] },
  mcp,
});

test('a host can add protocol versions without forking the surface', async () => {
  const gateway = makeGateway({ protocolVersions: ['2027-01-01', ...[]] });
  assert.equal(await init(gateway, '2027-01-01'), '2027-01-01');
});

test('the built-in versions stay served when the host adds more', async () => {
  const gateway = makeGateway({ protocolVersions: ['2027-01-01'] });
  assert.equal(await init(gateway, '2025-06-18'), '2025-06-18');
});

test('an unknown version falls back to the newest configured one', async () => {
  const gateway = makeGateway({ protocolVersions: ['2027-01-01'] });
  assert.equal(await init(gateway, '1999-01-01'), '2027-01-01');
  const plain = makeGateway();
  assert.equal(await init(plain, '1999-01-01'), MCP_DEFAULT_VERSION);
});
