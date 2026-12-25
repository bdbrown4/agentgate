/**
 * End-to-end: one retailer's catalog, searchable through a real agent
 * client, with a signed-in customer approving exactly one draft quote.
 *
 * Everything runs against the real console server and the real gateway -
 * no mocks of the permission path.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { startConsole } from '../../../examples/merchant-console/server.ts';

let running: Awaited<ReturnType<typeof startConsole>>;
let base = '';
let cookie = '';

const request = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    redirect: 'manual',
    ...init,
    headers: { ...(cookie ? { cookie } : {}), ...(init.headers ?? {}) },
  });

const form = (path: string, fields: Record<string, string | number | Array<string | number>>) => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(key, String(item));
  }
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
};

const text = async (response: Response) => response.text();

/** Every visible input has a label; the page has one h1 and a skip link. */
const assertAccessible = (page: string) => {
  assert.match(page, /class="skip" href="#main"/, 'skip link');
  assert.equal((page.match(/<h1/g) ?? []).length, 1, 'exactly one h1');
  const labels = new Set([...page.matchAll(/<label[^>]*for="([^"]+)"/g)].map((m) => m[1]));
  for (const match of page.matchAll(/<(input|select)[^>]*>/g)) {
    const tag = match[0];
    if (tag.includes('type="hidden"')) continue;
    const id = /id="([^"]+)"/.exec(tag)?.[1];
    assert.ok(id && labels.has(id), `control ${tag.slice(0, 60)} has a label`);
  }
};

before(async () => {
  running = await startConsole({ port: 0 });
  base = running.url;
});

after(() => {
  running.server.close();
});

test('a merchant signs in, connects an assistant and grants read-only access', async () => {
  const home = await request('/');
  assert.equal(home.status, 200);
  const homePage = await text(home);
  assertAccessible(homePage);
  assert.match(homePage, /Continue as Sam Rivera/);

  const signIn = await form('/signin', { as: 'user-sam' });
  assert.equal(signIn.status, 303);
  cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /^mc_session=/);

  const dashboard = await request('/console');
  assert.equal(dashboard.status, 200);
  assertAccessible(await text(dashboard));

  const connect = await form('/console/connect', { assistant: 'SubQ Savant' });
  assert.equal(connect.status, 303);
  const consentUrl = connect.headers.get('location') ?? '';
  assert.match(consentUrl, /^\/console\/consent\?connection=/);

  const consent = await request(consentUrl);
  assert.equal(consent.status, 200);
  const consentPage = await text(consent);
  assertAccessible(consentPage);
  assert.match(consentPage, /Allow SubQ Savant to read your shop\?/);
  assert.match(consentPage, /cannot.*place an order/s);

  const connectionId = new URL(consentUrl, base).searchParams.get('connection')!;
  const grant = await form('/console/grant', {
    connection: connectionId,
    scope: ['catalog:read', 'calendar:read', 'quotes:read'],
  });
  assert.equal(grant.status, 303);
  const connection = running.app.console.state.connections.get(connectionId)!;
  assert.deepEqual(connection.scopes, ['catalog:read', 'calendar:read', 'quotes:read']);
});

test('the assistant searches the real catalog through the gateway', async () => {
  const connectionId = [...running.app.console.state.connections.keys()][0];
  const run = await form('/console/assistant/run', { connection: connectionId, action: 'search', query: 'kettle' });
  assert.equal(run.status, 303);
  const follow = await request(run.headers.get('location') ?? '');
  const page = await text(follow);
  const reply = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(page)?.[1] ?? '';
  assert.match(reply, /Stainless kettle/);
  assert.doesNotMatch(reply, /Maple cutting board/);
});

test('the calendar connector is separate from the catalog', async () => {
  const connectionId = [...running.app.console.state.connections.keys()][0];
  const run = await form('/console/assistant/run', { connection: connectionId, action: 'calendar', date: '2026-12-15' });
  assert.equal(run.status, 303);
  const page = await text(await request(run.headers.get('location') ?? ''));
  const reply = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(page)?.[1] ?? '';
  assert.match(reply, /2026-12-15/);
});

test('submitting a quote waits for the merchant, who approves exactly one', async () => {
  const connectionId = [...running.app.console.state.connections.keys()][0];
  const submit = await form('/console/assistant/run', { connection: connectionId, action: 'submit', productId: 'kettle-01', quantity: 2 });
  assert.equal(submit.status, 303);
  assert.match(submit.headers.get('location') ?? '', /waiting for your decision|assistant\?connection=/);

  // Nothing was ordered while the decision is pending.
  assert.equal(running.app.console.state.orders.size, 0);
  const pendingIds = [...(running.app.console.state.pending.get(connectionId) ?? [])];
  assert.equal(pendingIds.length, 1);
  const approvalId = pendingIds[0];

  const decidePage = await request(`/console/decide?approval=${approvalId}`);
  const decidePageText = await text(decidePage);
  assertAccessible(decidePageText);
  assert.match(decidePageText, /Approve this quote\?/);
  assert.match(decidePageText, /Stainless kettle|kettle-01/);

  const approve = await form('/console/decide', { approval: approvalId, decision: 'approve' });
  assert.equal(approve.status, 303);
  const afterApprove = await text(await request(approve.headers.get('location') ?? ''));
  assert.match(afterApprove, /Approved once/);

  // Approval alone orders nothing - the order happens on the retry.
  assert.equal(running.app.console.state.orders.size, 0);
});

test('retrying the approved quote creates the order and a receipt', async () => {
  const connectionId = [...running.app.console.state.connections.keys()][0];
  // The first retry consumes the one approval.
  const retry = await form('/console/assistant/run', { connection: connectionId, action: 'submit', productId: 'kettle-01', quantity: 2 });
  assert.equal(retry.status, 303);
  const orders = [...running.app.console.state.orders.values()];
  assert.equal(orders.length, 1);
  assert.equal(orders[0].total, 68);
  assert.equal(orders[0].connectionId, connectionId);

  // The approval was single-use: the same request now waits again.
  const second = await form('/console/assistant/run', { connection: connectionId, action: 'submit', productId: 'kettle-01', quantity: 2 });
  assert.equal(second.status, 303);
  assert.equal(running.app.console.state.orders.size, 1);

  const receipt = await request(`/console/receipt?order=${orders[0].id}`);
  const receiptPage = await text(receipt);
  assert.match(receiptPage, /Receipt/);
  assert.match(receiptPage, /\$68/);
});

test('revoking access kills the pending decision and the next protected call', async () => {
  const connectionId = [...running.app.console.state.connections.keys()][0];
  const connection = running.app.console.state.connections.get(connectionId)!;

  // A second pending decision exists when access is revoked.
  await form('/console/assistant/run', { connection: connectionId, action: 'submit', productId: 'pan-12', quantity: 1 });
  const pendingId = [...(running.app.console.state.pending.get(connectionId) ?? [])][0];
  assert.ok(pendingId);

  const revoke = await form('/console/revoke', { connection: connectionId });
  assert.equal(revoke.status, 303);
  assert.equal(connection.status, 'revoked');

  // The browser session stays active...
  const dashboard = await request('/console');
  assert.equal(dashboard.status, 200);
  // ...the pending decision is gone...
  const decide = await request(`/console/decide?approval=${pendingId}`);
  assert.match(await text(decide), /Nothing to decide/);
  // ...and the gateway rejects the connection's very next call.
  const mcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${connection.token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }),
  });
  assert.equal(mcp.status, 401);
});

test('deleting history clears it', async () => {
  assert.ok(running.app.console.state.history.length > 0);
  const removed = await form('/console/history/delete', {});
  assert.equal(removed.status, 303);
  assert.equal(running.app.console.state.history.length, 0);
});
