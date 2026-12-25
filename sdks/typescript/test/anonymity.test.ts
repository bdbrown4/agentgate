// ── Anonymity: no shared 'anon' identity ─────────────────────────────
// Two visitors who present no credential must never be one principal:
// a shared label would confer ownership of each other's approvals,
// sessions and private state. Regressions are independently constructed
// from the recheck finding ANON (src/middleware.ts:54).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { authenticate } from '../src/middleware.ts';
import { ApprovalGate } from '../src/approval.ts';
import { MemoryStore } from '../src/state.ts';
import type { Principal } from '../src/types.ts';

const visitor = async (sessionId?: string): Promise<Principal> => {
  const headers = sessionId ? { 'mcp-session-id': sessionId } : undefined;
  const outcome = await authenticate(new Request('https://gw.example/mcp', { headers }), undefined);
  assert.ok('principal' in outcome, 'an open gateway admits anonymous callers');
  return outcome.principal;
};

const gate = () =>
  new ApprovalGate({ store: new MemoryStore(), url: (id) => `https://gw.example/approve/${id}` });

const human: Principal = { id: 'key:ada', name: 'ada', scopes: [], anonymous: false };

test('ANON: two visitors with no credential are different principals, never the shared label', async () => {
  const first = await visitor();
  const second = await visitor();
  assert.equal(first.anonymous, true);
  assert.deepEqual(first.scopes, []);
  assert.notEqual(first.id, 'anon', 'a shared anonymous label is an ownership bug');
  assert.notEqual(first.id, second.id, 'two visitors are two principals');
});

test('ANON: a transport session is the anonymous identity; different sessions differ', async () => {
  const a1 = await visitor('session-a');
  const a2 = await visitor('session-a');
  const b = await visitor('session-b');
  assert.equal(a1.id, a2.id, 'returning with the same session is the same visitor');
  assert.notEqual(a1.id, b.id, 'a different session is a different visitor');
  assert.notEqual(a1.id, (await visitor()).id, 'no session is not the session visitor');
});

test('ANON: an approval granted to one anonymous visitor authorizes no other', async () => {
  const approvals = gate();
  const first = await visitor();
  const pending = await approvals.check(first, 'charge_card', { amount: 5 });
  assert.equal(pending.kind, 'pending');
  const granted = await approvals.decide((pending as { id: string }).id, 'approve', human);
  assert.equal(granted?.status, 'granted');

  // A different visitor with the same tool and arguments must not inherit it.
  const second = await visitor();
  assert.equal((await approvals.check(second, 'charge_card', { amount: 5 })).kind, 'pending');

  // Neither does the same visitor returning without a transport session:
  // per-request identities are not continuity, so this fails closed.
  const returning = await visitor();
  assert.equal((await approvals.check(returning, 'charge_card', { amount: 5 })).kind, 'pending');
});

test('ANON: within one transport session the returning visitor reclaims its own approval', async () => {
  const approvals = gate();
  const pending = await approvals.check(await visitor('session-c'), 'charge_card', { amount: 6 });
  assert.equal(pending.kind, 'pending');
  assert.deepEqual(await approvals.check(await visitor('session-c'), 'charge_card', { amount: 6 }), pending);
});

test('ANON: an anonymous MCP session is owned by its session id through its lifecycle', async () => {
  const gateway = createAgentGateway({ site: { name: 'Anon Co', url: 'https://anon.example' }, mcp: { tools: [] } });
  const call = (body: unknown, session?: string) =>
    gateway.handle(
      new Request('https://anon.example/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  const init = await call({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });
  const session = init.headers.get('mcp-session-id');
  assert.ok(session, 'initialize mints a session');
  const list = () => call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal((await list()).status, 200, 'the session works for its owner');
  assert.equal(
    (await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'not-a-session')).status,
    404,
    'an unknown session is refused',
  );
  const ended = await gateway.handle(
    new Request('https://anon.example/mcp', { method: 'DELETE', headers: { 'mcp-session-id': session } }),
  );
  // A session id is a shared bearer value: two anonymous callers presenting it
  // are indistinguishable, so destructive deletion is refused and the session
  // ends by idle expiry instead (MCP allows 405 for DELETE).
  assert.equal(ended.status, 405, 'anonymous DELETE is refused');
  assert.equal((await list()).status, 200, 'the refused DELETE leaves the session intact');
});

test('ANON: an authenticated session is deleted only by its verified owner', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Anon Co', url: 'https://anon.example' },
    mcp: { tools: [] },
    auth: {
      keys: [
        { key: 'owner-key', name: 'owner', scopes: ['*'] },
        { key: 'other-key', name: 'other', scopes: ['*'] },
      ],
    },
  });
  const call = (body: unknown, session?: string, key?: string) =>
    gateway.handle(
      new Request('https://anon.example/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'mcp-session-id': session } : {}),
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  const init = await call(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    },
    undefined,
    'owner-key',
  );
  const session = init.headers.get('mcp-session-id');
  assert.ok(session, 'initialize mints a session');
  const list = (key?: string) => call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, session, key);
  const del = (key?: string) =>
    gateway.handle(
      new Request('https://anon.example/mcp', {
        method: 'DELETE',
        headers: { 'mcp-session-id': session, ...(key ? { authorization: `Bearer ${key}` } : {}) },
      }),
    );

  assert.equal((await del('other-key')).status, 404, 'an unrelated principal cannot delete it');
  assert.equal((await del()).status, 405, 'no credentials cannot delete it');
  assert.equal((await list('owner-key')).status, 200, 'the session survives refused deletions');
  assert.equal((await del('owner-key')).status, 204, 'the owner ends it');
  assert.equal((await list('owner-key')).status, 404, 'an ended session starts over');
});
