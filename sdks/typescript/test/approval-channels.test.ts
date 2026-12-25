import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { McpTool } from '../src/surfaces/mcp.ts';

const chargeTool: McpTool = {
  name: 'charge_card',
  scopes: ['pay:write'],
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  handler: (args: { amount: number }) => ({ content: [{ type: 'text', text: `charged ${args.amount}` }] }),
};

const makeGateway = (approvals: Record<string, unknown> = {}) =>
  createAgentGateway({
    site: { name: 'Approvals Inc', url: 'https://approve.example' },
    auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['pay:write'] }] },
    mcp: { tools: [chargeTool] },
    approvals: { require: ['charge_card'], allowAnonymousDecisions: true, ...approvals },
  });

const call = async (gateway: ReturnType<typeof makeGateway>, args: unknown) => {
  const res = await gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ben-key' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'charge_card', arguments: args } }),
  }));
  return (await res.json()).result;
};

type ApprovalNotice = { id: string; url: string; tool: string; status: string; channel: string };

test('a pending approval carries a machine-readable notice next to the link text', async () => {
  const out = await call(makeGateway(), { amount: 5 });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /Approval required: open https:\/\/approve\.example\/approvals\//);
  const notice = out.structuredContent.approval as ApprovalNotice;
  assert.equal(notice.status, 'pending');
  assert.equal(notice.channel, 'link');
  assert.equal(notice.tool, 'charge_card');
  assert.match(notice.url, new RegExp(`/approvals/${notice.id}$`));
});

test('a consumer-defined channel controls what the agent sees', async () => {
  const gateway = makeGateway({
    channels: [{
      name: 'slack',
      deliver: (request: { id: string }) => ({
        content: [{ type: 'text', text: `approval ${request.id} posted to #ops` }],
        isError: true,
      }),
    }],
  });
  const out = await call(gateway, { amount: 5 });
  assert.match(out.content[0].text, /posted to #ops/);
  assert.equal(out.structuredContent.approval.channel, 'slack');
});

test('a channel that returns nothing falls back to the approval link', async () => {
  const gateway = makeGateway({ channels: [{ name: 'audit-log', deliver: () => undefined }] });
  const out = await call(gateway, { amount: 5 });
  assert.match(out.content[0].text, /Approval required: open https:\/\/approve\.example\/approvals\//);
  assert.equal(out.structuredContent.approval.channel, 'link');
});

test('channels receive the approval id, url, tool and principal', async () => {
  const seen: string[] = [];
  const gateway = makeGateway({
    channels: [{
      name: 'capture',
      deliver: (request: { id: string; url: string; tool: string; principal: { id: string } }) => {
        seen.push(`${request.tool} ${request.principal.id.startsWith('key:')} ${request.url.endsWith(request.id)}`);
        return undefined;
      },
    }],
  });
  await call(gateway, { amount: 5 });
  assert.deepEqual(seen, ['charge_card true true']);
});

test('a denied approval carries the same notice with status denied', async () => {
  const gateway = makeGateway();
  const pending = await call(gateway, { amount: 5 });
  const id = (pending.structuredContent.approval as ApprovalNotice).id;
  await gateway.handle(new Request(`https://approve.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'decision=deny',
  }));
  const out = await call(gateway, { amount: 5 });
  assert.equal(out.content[0].text, 'Approval denied: a human rejected this call.');
  assert.equal(out.structuredContent.approval.status, 'denied');
  assert.equal(out.structuredContent.approval.id, id);
});
