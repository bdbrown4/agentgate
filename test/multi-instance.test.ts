import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createStateTaskStore } from '../src/surfaces/a2a.ts';
import type { Approver, Principal } from '../src/types.ts';

/**
 * A1: multi-instance behavior.
 * - Shared quotas live in one atomic counter, so N instances enforce one
 *   limit per identity, and tenants do not share a quota.
 * - Approval, revocation and A2A task ownership survive a restart.
 * - When required authorization state is unavailable, protected writes stop.
 */

const SESSIONS: Record<string, Approver> = {
  'session-approver': { id: 'human:dana', name: 'Dana Approver', tenant: 'tenant-a' },
};

let writes = 0;
const createQuote = {
  name: 'create_quote',
  scopes: ['quotes:write'],
  inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
  handler: (args: { sku: string }) => {
    writes += 1;
    return { content: [{ type: 'text' as const, text: `draft for ${args.sku}` }] };
  },
};

interface MakeOptions {
  store?: StateStore;
  rateMax?: number;
  windowMs?: number;
  approvals?: boolean;
}

const makeGateway = (options: MakeOptions = {}) => {
  const gateway = createAgentGateway({
    site: { name: 'Quotes Inc', url: 'https://quotes.example' },
    state: options.store,
    auth: {
      keys: [
        { key: 'acme-key', name: 'acme', scopes: ['quotes:write'] },
        { key: 'other-key', name: 'other-co', scopes: ['quotes:write'] },
      ],
    },
    mcp: { tools: [createQuote] },
    rateLimit: { max: options.rateMax ?? 10, windowMs: options.windowMs ?? 60_000, store: options.store },
    ...(options.approvals === false
      ? {}
      : {
          approvals: {
            require: ['create_quote'],
            csrfSecret: 'test-secret',
            authenticateApprover: (request: Request) => {
              const session = /session=([\w-]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
              return session ? SESSIONS[session] : undefined;
            },
          },
        }),
  });
  return gateway;
};

type Gateway = ReturnType<typeof makeGateway>;

const request = (key: string) =>
  new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

const call = async (gateway: Gateway, key: string, args: unknown = { sku: 'WIDGET' }) => {
  const res = await gateway.handle(new Request('https://quotes.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_quote', arguments: args } }),
  }));
  const body = await res.json() as any;
  return body.result;
};

const pendingId = async (gateway: Gateway) => {
  const result = await call(gateway, 'acme-key');
  const match = /\/approvals\/([A-Za-z0-9_-]+)/.exec(result.content[0].text);
  assert.ok(match, `no approval link in: ${result.content[0].text}`);
  return match[1];
};

const decide = async (gateway: Gateway, id: string, decision: 'approve' | 'deny' = 'approve') => {
  const page = await gateway.handle(new Request(`https://quotes.example/approvals/${id}`, { headers: { cookie: 'session=session-approver' } }));
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(csrf, 'no signed form token');
  return gateway.handle(new Request(`https://quotes.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'session=session-approver' },
    body: new URLSearchParams({ decision, csrf }).toString(),
  }));
};

const sqlite = () => createSqliteStore(new DatabaseSync(':memory:'));

// ── shared quotas ────────────────────────────────────────────────────

const quotaRun = async (store: StateStore) => {
  const one = makeGateway({ store });
  const two = makeGateway({ store });
  const instances = [one, two];
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, i) => instances[i % 2]!.handle(request('acme-key'))),
  );
  const admitted = responses.filter((r) => r.status !== 429).length;
  const limited = responses.filter((r) => r.status === 429).length;
  assert.equal(admitted, 10, 'exactly the limit is admitted across both instances');
  assert.equal(limited, 10);

  // A second tenant gets its own quota.
  const other = await two.handle(request('other-key'));
  assert.notEqual(other.status, 429);
};

test('memory: two instances share one quota per identity', async () => {
  await quotaRun(new MemoryStore());
});

test('sqlite: two instances share one quota per identity', async () => {
  await quotaRun(sqlite());
});

for (const backend of ['memory', 'sqlite']) {
  test(`${backend}: shared quotas reset exactly at the window boundary`, async (t) => {
    const windowMs = 200;
    const start = 1_800_000_000_000;
    let now = start - 1;
    t.mock.method(Date, 'now', () => now);
    const store = backend === 'sqlite' ? sqlite() : new MemoryStore();
    const one = makeGateway({ store, rateMax: 2, windowMs });
    const two = makeGateway({ store, rateMax: 2, windowMs });
    const status = async (gateway: Gateway) => (await gateway.handle(request('acme-key'))).status;

    // A call one millisecond early belongs to the preceding window.
    assert.equal(await status(one), 200);
    now = start;
    assert.equal(await status(two), 200);
    assert.equal(await status(one), 200);
    assert.equal(await status(two), 429);
    now = start + windowMs - 1;
    assert.equal(await status(one), 429);
    now += 1;
    assert.equal(await status(two), 200);
    assert.equal(await status(one), 200);
    assert.equal(await status(two), 429);
  });
}

test('a quota-store outage degrades to per-instance limits, never to no limit', async () => {
  const store = new MemoryStore();
  const gateway = makeGateway({ store, rateMax: 2 });
  store.incr = async () => { throw new Error('quota backend down'); };
  const statuses: number[] = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await gateway.handle(request('acme-key'))).status);
  assert.equal(statuses.filter((s) => s === 429).length, 2, 'the local bucket still caps the instance');
});

// ── approvals across restart ────────────────────────────────────────

test('an approval created by one instance is decided and consumed by another', async () => {
  writes = 0;
  const store = sqlite();
  const one = makeGateway({ store });
  const two = makeGateway({ store });

  const id = await pendingId(one);
  assert.equal((await decide(two, id)).status, 200);

  const executed = await call(two, 'acme-key');
  assert.equal(executed.content[0].text, 'draft for WIDGET');
  assert.equal(writes, 1);

  const retry = await call(one, 'acme-key');
  assert.match(retry.content[0].text, /approval|Approval/i); // consumed: a fresh decision is needed
  assert.equal(writes, 1);
});

test('a revoked approval authorizes nothing, across restart', async () => {
  writes = 0;
  const store = sqlite();
  const one = makeGateway({ store });
  const two = makeGateway({ store });

  const id = await pendingId(one);
  assert.equal(await one.approvals!.revoke(id), true);
  assert.equal((await one.approvals!.get(id))?.status, 'revoked');

  const retry = await call(two, 'acme-key');
  assert.match(retry.content[0].text, /approval|Approval/i);
  assert.equal(writes, 0);
  assert.equal(await two.approvals!.decide(id, 'approve', SESSIONS['session-approver']), undefined, 'a revoked approval cannot be decided');
});

test('authorization state outage stops protected writes, and recovers', async () => {
  writes = 0;
  const store = new MemoryStore();
  const gateway = makeGateway({ store });
  const original = store.get.bind(store);
  store.get = async () => { throw new Error('approval store down'); };
  const result = await call(gateway, 'acme-key');
  assert.equal(result.isError, true);
  assert.equal(writes, 0);
  store.get = original;
  const recovered = await call(gateway, 'acme-key');
  assert.match(recovered.content[0].text, /Approval required/, 'after the store recovers the approval flow works again');
  assert.equal(writes, 0);
});

// ── A2A task ownership across restart ───────────────────────────────

test('A2A task ownership survives restart with a state-backed task store', async () => {
  const store = sqlite();
  const task = (id: string) => ({ kind: 'task' as const, id, status: { state: 'working' as const, timestamp: new Date().toISOString() } });
  const make = () => createAgentGateway({
    site: { name: 'Task Co', url: 'https://task.example' },
    state: store,
    auth: { keys: [{ key: 'alice-key', name: 'alice' }, { key: 'bob-key', name: 'bob' }] },
    a2a: { onMessage: () => task('task-1'), store: createStateTaskStore(store) },
  });
  const rpc = (key: string, body: unknown) => new Request('https://task.example/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const one = make();
  const two = make();
  await one.handle(rpc('alice-key', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'do it' }] } } }));

  const mine = await (await two.handle(rpc('alice-key', { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { id: 'task-1' } }))).json() as any;
  assert.equal(mine.result.status.state, 'working');

  const theirs = await (await two.handle(rpc('bob-key', { jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { id: 'task-1' } }))).json() as any;
  assert.equal(theirs.error.code, -32001, 'another caller cannot read the task');
});

// ── atomic operations on a shared store ─────────────────────────────

test('sqlite: compareAndSet is atomic - exactly one writer wins', async () => {
  // The OS temp dir, never the working directory (TMPDIR is unset on Windows).
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-cas-'));
  const path = join(dir, 'cas.db');
  const dbA = new DatabaseSync(path);
  const dbB = new DatabaseSync(path);
  const a = createSqliteStore(dbA);
  const b = createSqliteStore(dbB);
  await a.set('k', { v: 1 });
  const [first, second] = await Promise.all([
    a.compareAndSet!('k', { v: 1 }, { v: 2 }),
    b.compareAndSet!('k', { v: 1 }, { v: 3 }),
  ]);
  assert.deepEqual([first, second].filter(Boolean).length, 1);
  assert.deepEqual(await a.get('k'), first ? { v: 2 } : { v: 3 });
  dbA.close();
  dbB.close();
  rmSync(dir, { recursive: true, force: true });
});
