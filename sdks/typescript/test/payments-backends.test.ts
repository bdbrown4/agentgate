// ── Payments and approvals against real backends ────────────────────
// The same guarantees (one economic operation per idempotency key,
// recovery after an ambiguous outcome, durable state across restarts,
// exactly one winner between two workers, an authenticated single-use
// approval page) must hold on every supported StateStore - not just
// memory. SQLite always; Redis and PostgreSQL when AGENTGATE_TEST_*_URL
// is set (see C:/dev/agentgate-services/SERVICES.md).

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import { createAgentGateway } from '../src/gateway.ts';
import { OperationJournal } from '../src/operations.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import type { PaymentReceipt } from '../src/payments/contracts.ts';
import type { Approver, Principal } from '../src/types.ts';

const USD = moneyFormat('USD', 2);
const ben: Principal = { id: 'ben', name: 'ben', scopes: ['payments:read', 'payments:pay'], anonymous: false };
const require = createRequire(import.meta.url);
const load = (name: string): any => {
  try {
    return require(name);
  } catch {
    return undefined;
  }
};

const makeEngine = (store: StateStore, sandbox = new SandboxMethod()) => {
  const receipts = new Map<string, PaymentReceipt>();
  const journal = new OperationJournal({ store });
  const engine = new PaymentsEngine({
    store,
    journal,
    host: {
      methods: [sandbox],
      receipts: {
        save: async (receipt) => {
          receipts.set(receipt.operationId, receipt);
        },
        get: async (id) => receipts.get(id),
      },
    },
  });
  return { engine, journal, sandbox, receipts };
};

const pay = (engine: PaymentsEngine, key = 'order-1') =>
  engine.pay({
    principal: ben,
    action: 'tool:widget',
    merchant: 'Mentor Kitchen Supply',
    items: [{ id: 'widget', quantity: 1, unit: money(1299, USD) }],
    total: money(1299, USD),
    idempotencyKey: key,
    tool: 'widget',
  });

// ── Backends ─────────────────────────────────────────────────────────
interface Backend {
  name: string;
  store: () => StateStore;
  cleanup?: () => Promise<void>;
}

const backends = (): Backend[] => {
  const list: Backend[] = [
    { name: 'memory', store: () => new MemoryStore() },
    { name: 'sqlite', store: () => createSqliteStore(new DatabaseSync(':memory:')) },
  ];
  const redisUrl = process.env.AGENTGATE_TEST_REDIS_URL;
  if (redisUrl && load('redis')) {
    // One connection per backend list; adapters are stateless and share it.
    const client = load('redis').createClient({ url: redisUrl });
    // A closing socket surfaces as an 'error' event; without a listener that
    // is an uncaught exception and the run never exits.
    client.on('error', () => {});
    client.connect().catch(() => undefined);
    list.push({
      name: 'redis',
      store: () => createRedisStore(client as RedisLike, { prefix: `agentgate-test:payments:${Date.now()}:` }),
      cleanup: async () => {
        if (client.isOpen) await client.quit().catch(() => client.destroy());
      },
    });
  }
  const postgresUrl = process.env.AGENTGATE_TEST_POSTGRES_URL;
  if (postgresUrl && load('pg')) {
    const { Pool } = load('pg');
    const pool = new Pool({ connectionString: postgresUrl });
    list.push({
      name: 'postgres',
      store: () => createPostgresStore(pool as PostgresLike, { table: `agentgate_test_payments_${Date.now()}` }),
      cleanup: async () => {
        await pool.end();
      },
    });
  }
  return list;
};

for (const backend of backends()) {
  test(`${backend.name}: one payment is one economic operation across retries, restarts and two workers`, async () => {
    const store = backend.store();
    try {
      await store.clear();

      // 1. The happy path: one dispatch, one capture, durable success.
      const a = makeEngine(store);
      const first = await pay(a.engine);
      assert.equal(first.result, 'paid');
      if (first.result === 'paid') assert.ok(first.receipt);
      const op1 = (first as { receipt: { operationId: string } }).receipt.operationId;
      assert.equal(a.sandbox.dispatches.length, 1);
      assert.equal(a.sandbox.captures, 1);
      assert.equal(await a.journal.status(op1), 'succeeded');

      // 2. A retry with the same key adds no second economic effect.
      const dup = await pay(a.engine);
      assert.equal(dup.result, 'already-paid');
      assert.equal(a.sandbox.dispatches.length, 1);

      // 3. An ambiguous outcome (the response was lost after the charge
      //    committed) stays unknown and durable - then a FRESH engine over
      //    the same store reconciles it from provider evidence.
      const dropped = new SandboxMethod({ behaviors: ['commit-then-drop'] });
      const b = makeEngine(store, dropped);
      const unknown = await pay(b.engine, 'order-2');
      assert.equal(unknown.result, 'needs-reconcile');
      const op2 = (unknown as { operationId: string }).operationId;
      assert.equal(await b.journal.status(op2), 'unknown');
      const restarted = makeEngine(store, dropped);
      const reconciled = await restarted.engine.reconcile(op2);
      assert.equal(reconciled.result, 'succeeded');
      assert.equal(dropped.captures, 1);
      assert.equal(await restarted.journal.status(op2), 'reconciled');

      // 4. Two workers, one key: exactly one dispatch between them.
      const shared = new SandboxMethod();
      const w1 = makeEngine(store, shared);
      const w2 = makeEngine(store, shared);
      const [r1, r2] = await Promise.all([pay(w1.engine, 'order-3'), pay(w2.engine, 'order-3')]);
      assert.equal(shared.dispatches.length, 1);
      const outcomes = [r1.result, r2.result];
      assert.ok(outcomes.includes('paid') || outcomes.includes('already-paid'), outcomes.join(','));
      assert.ok(!outcomes.includes('failed'), outcomes.join(','));
    } finally {
      await store.clear();
      await backend.cleanup?.();
    }
  });
}

// ── The authenticated approval page, end to end ──────────────────────

const SESSIONS: Record<string, Approver> = {
  'session-human': { id: 'human:dana', name: 'Dana Approver' },
  'session-requester': { id: 'agent:bot', name: 'Bot Requester' },
};
const bot: Principal = { id: 'agent:bot', name: 'bot', scopes: [], anonymous: false };

const makeGateway = (store?: StateStore) =>
  createAgentGateway({
    site: { name: 'Approvals Inc', url: 'https://approve.example' },
    ...(store ? { state: store } : {}),
    approvals: {
      require: [],
      csrfSecret: 'test-secret',
      separateRequester: true,
      authenticateApprover: (request: Request) => {
        const session = /session=([\w-]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
        return session ? SESSIONS[session] : undefined;
      },
    },
  });

const get = (gateway: ReturnType<typeof makeGateway>, id: string, cookie?: string) =>
  gateway.handle(new Request(`https://approve.example/approvals/${id}`, { headers: cookie ? { cookie } : {} }));

const post = (gateway: ReturnType<typeof makeGateway>, id: string, fields: Record<string, string>, cookie?: string) =>
  gateway.handle(new Request(`https://approve.example/approvals/${id}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
  }));

const csrfFrom = (page: string) => {
  const match = /name="csrf" value="([^"]+)"/.exec(page);
  assert.ok(match, 'approval page has no signed form token');
  return match[1];
};

for (const backend of backends()) {
  test(`${backend.name}: the approval page demands an authenticated independent human and is single-use`, async () => {
    const store = backend.store();
    try {
      await store.clear();
      const gateway = makeGateway(store);
      const gate = gateway.approvals!;

      // A payment-style check: an identified, independent approver required.
      const first = await gate.check(bot, 'charge_card', { amount: 5 }, { independent: true });
      assert.equal(first.kind, 'pending');
      const id = (first as { id: string }).id;

      // The requester cannot even see or decide the request.
      const self = await get(gateway, id, 'session=session-requester');
      assert.equal(self.status, 403);

      // Anonymous visitors get nothing either.
      assert.equal((await get(gateway, id)).status, 401);

      // The human opens the page, decides with the signed form...
      const page = await get(gateway, id, 'session=session-human');
      assert.equal(page.status, 200);
      const csrf = csrfFrom(await page.text());

      // ...but a stale/foreign token is refused.
      const forged = await post(gateway, id, { csrf: 'not-the-token', decision: 'approve' }, 'session=session-human');
      assert.equal(forged.status, 403);

      const approved = await post(gateway, id, { csrf, decision: 'approve' }, 'session=session-human');
      assert.equal(approved.status, 200);

      // The decision unlocks the call exactly once.
      const second = await gate.check(bot, 'charge_card', { amount: 5 }, { independent: true });
      assert.equal(second.kind, 'approved');
      const third = await gate.check(bot, 'charge_card', { amount: 5 }, { independent: true });
      assert.equal(third.kind, 'pending');

      // A denied request stays denied.
      const denyCheck = await gate.check(bot, 'charge_card', { amount: 6 }, { independent: true });
      const denyId = (denyCheck as { id: string }).id;
      const denyPage = await get(gateway, denyId, 'session=session-human');
      const denyCsrf = csrfFrom(await denyPage.text());
      await post(gateway, denyId, { csrf: denyCsrf, decision: 'deny' }, 'session=session-human');
      const after = await gate.check(bot, 'charge_card', { amount: 6 }, { independent: true });
      assert.equal(after.kind, 'denied');
    } finally {
      await store.clear();
      await backend.cleanup?.();
    }
  });
}
