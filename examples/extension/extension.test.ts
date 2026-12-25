import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';
import { MemoryStore } from '../../sdks/typescript/src/state.ts';
import { createFileStore } from './file-store.ts';
import { createShopGateway } from './gateway.ts';
import { checkStore } from './conformance/state-store-conformance.ts';

const call = async (gateway: ReturnType<typeof createShopGateway>, name: string, args: unknown, token?: string) => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = await res.json() as any;
  return { status: res.status, text: body.result?.content?.[0]?.text ?? body.error?.message, code: body.error?.code };
};

test('the sample plugin is served under its namespace and needs its scope', async () => {
  const gateway = createShopGateway();
  assert.equal((await call(gateway, 'notes__list_notes', { orderId: 'order-1' }, 'staff-token')).text, 'left at front desk');
  assert.equal((await call(gateway, 'notes__add_note', { orderId: 'order-1', note: 'called customer' }, 'staff-token')).text, 'saved 2 note(s) on order-1');

  const anonymous = await call(gateway, 'notes__list_notes', { orderId: 'order-1' });
  assert.equal(anonymous.code, -32602);
  assert.equal(anonymous.text, 'Unknown tool: notes__list_notes');
});

test('the custom file store carries the shared quota across gateway restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-file-store-'));
  const storePath = join(dir, 'state.json');
  const make = () => createAgentGateway({
    site: { name: 'Notes Shop', url: 'https://notes.example' },
    state: createFileStore(storePath),
    rateLimit: { max: 1, windowMs: 60_000, store: createFileStore(storePath) },
    mcp: { tools: [{ name: 'ping', description: 'Ping.', public: true, inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'pong' }] }) }] },
  });

  const first = make();
  assert.equal((await call(first, 'ping', {})).text, 'pong');

  const second = make();
  const limited = await call(second, 'ping', {});
  assert.equal(limited.status, 429, 'the quota written by the first gateway is enforced by the second');
});

test('both sample stores pass the conformance kit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-conformance-'));
  const memory = await checkStore('memory', new MemoryStore(), { approvals: true });
  assert.deepEqual(memory.failures, []);
  const file = await checkStore('file', createFileStore(join(dir, 'store.json')), { expiry: true });
  assert.deepEqual(file.failures, []);
  const unsupported = await checkStore('file', createFileStore(join(dir, 'store.json')), { approvals: true });
  assert.equal(unsupported.failures.length, 3);
  for (const method of ['take', 'add', 'compareAndSet']) {
    assert.ok(unsupported.failures.some(message => message.includes('approvals require atomic ' + method)));
  }
});
