// ── MPP: one-time paid HTTP resources and MCP tools ──────────────────
// HTTP 402 challenge -> credential -> resource + Payment-Receipt.
// Replays recover the first outcome; they never pay twice.

import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore, type StateStore } from '../src/state.ts';
import { createSqliteStore } from '../src/state/sqlite.ts';
import { createRedisStore, type RedisLike } from '../src/state/redis.ts';
import { createPostgresStore, type PostgresLike } from '../src/state/postgres.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import {
  Mpp, SandboxMppMethod, mountMpp, parseChallenge, decodeCredential,
  encodeCredential, encodeReceipt, serializeChallenge, MppError, MPP_DRAFT, MPP_MCP_BINDING,
} from '../src/payments/mpp.ts';

const USD = moneyFormat('USD', 2);

const require = createRequire(import.meta.url);
const load = (name: string): any => {
  try { return require(name); } catch { return undefined; }
};
// The backend matrix: this whole file - the MPP recovery group included - runs
// against a shared store when one is configured. Redis and Postgres come from
// C:/dev/agentgate-services/SERVICES.md; SQLite uses a fresh in-process database.
const backend = process.env.AGENTGATE_TEST_REDIS_URL && load('redis') ? 'redis'
  : process.env.AGENTGATE_TEST_POSTGRES_URL && load('pg') ? 'postgres'
  : process.env.AGENTGATE_TEST_SQLITE ? 'sqlite'
  : 'memory';
const namespace = `agentgate_test_mpp_${process.pid}_${Date.now()}`;
let redisClient: any;
let pgPool: any;
const testStore = (): StateStore => {
  switch (backend) {
    case 'sqlite': return createSqliteStore(new DatabaseSync(':memory:'));
    case 'redis': {
      redisClient ??= (() => {
        const client = load('redis').createClient({ url: process.env.AGENTGATE_TEST_REDIS_URL });
        // A closing socket surfaces as an 'error' event; without a listener
        // that is an uncaught exception and the run never exits.
        client.on('error', () => {});
        client.connect().catch(() => undefined);
        return client;
      })();
      return createRedisStore(redisClient as RedisLike, { prefix: `${namespace}:` });
    }
    case 'postgres': {
      pgPool ??= new (load('pg').Pool)({ connectionString: process.env.AGENTGATE_TEST_POSTGRES_URL });
      return createPostgresStore(pgPool as PostgresLike, { table: `${namespace}_kv` });
    }
    default: return new MemoryStore();
  }
};
after(async () => {
  if (redisClient?.isOpen) await redisClient.quit().catch(() => redisClient.destroy());
  if (pgPool) await pgPool.end();
});

let setupCount = 0;
const setup = (options: {
  clock?: { now: number };
  requireAuth?: boolean;
  deliver?: () => Response | Promise<Response>;
  mcpDeliver?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  methodError?: Error;
  onDeliveryFailure?: (error: unknown) => 'failed' | 'refund-review';
  leaseSeconds?: number;
  store?: StateStore;
} = {}) => {
  const store = options.store ?? testStore();
  // A challenge id is derived from the request, so every setup gets its own
  // URL: on a SHARED store (redis/postgres) two tests with the same fake
  // clock would otherwise collide on one used/outcome key and one test would
  // recover the other's delivered payment instead of exercising its own.
  const nonce = (setupCount += 1);
  const sandbox = new SandboxMppMethod('test-secret');
  // A method registered under the same name that throws a caller-supplied
  // error: lets a test prove the gateway never republishes method text.
  const method = options.methodError
    ? { capabilities: () => sandbox.capabilities(), verify: (): never => { throw options.methodError!; } }
    : sandbox;
  const clock = options.clock ?? { now: Date.now() };
  const mpp = new Mpp({
    store, realm: 'pay.example', challengeKey: 'server-challenge-key',
    methods: [method], defaultMethod: 'sandbox', ttlSeconds: 300,
    ...(options.leaseSeconds !== undefined ? { leaseSeconds: options.leaseSeconds } : {}),
    now: () => clock.now,
  });
  let deliveries = 0;
  const gateway = createAgentGateway({
    site: { name: 'Pay Co', url: 'https://pay.example' },
    ...(options.requireAuth ? { auth: { keys: [{ key: 'ben-key', name: 'ben', scopes: ['weather:read'] }] } } : {}),
    state: store,
  });
  gateway.route('GET', '/free/summary', async () => new Response(JSON.stringify({ summary: 'free' }), { status: 200, headers: { 'content-type': 'application/json' } }));
  mountMpp(gateway, {
    mpp, store, path: '/paid/weather', price: money(1, USD),
    description: 'One weather report',
    auth: options.requireAuth ?? false,
    ...(options.onDeliveryFailure ? { onDeliveryFailure: (error) => options.onDeliveryFailure!(error) } : {}),
    async deliver() {
      deliveries += 1;
      if (options.deliver) return options.deliver();
      return new Response(JSON.stringify({ weather: 'sunny', deliveries }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    mcpTool: {
      name: 'mpp__weather',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
      deliver: (args) => options.mcpDeliver ? options.mcpDeliver() : { data: { city: args.city, weather: 'sunny' } },
    },
  });
  const credentialFor = (challengeHeader: string): string => {
    const challenge = parseChallenge(challengeHeader);
    return encodeCredential({ challenge: serializeChallenge(challenge), payload: sandbox.issue(challenge.id) });
  };
  const get = (headers: Record<string, string> = {}) =>
    gateway.handle(new Request(`https://pay.example/paid/weather?case=${nonce}`, { headers }));
  const callTool = (args: Record<string, unknown>, meta?: Record<string, unknown>) =>
    gateway.handle(new Request('https://pay.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mpp__weather', arguments: args, ...(meta ? { _meta: meta } : {}) } }),
    }));
  return { gateway, mpp, sandbox, store, clock, nonce, get, callTool, credentialFor, deliveries: () => deliveries };
};

test('the protocol snapshots are pinned', () => {
  assert.equal(MPP_DRAFT, 'draft-httpauth-payment-01');
  assert.equal(MPP_MCP_BINDING, 'draft-payment-transport-mcp-00');
});

test('a challenge round-trips through the Payment scheme', () => {
  const challenge = {
    id: 'abc', realm: 'pay.example', method: 'sandbox', intent: 'charge',
    request: 'eyJhIjoxfQ', expires: '2026-01-01T00:00:00.000Z', digest: 'sha-256=xyz',
    description: 'One weather report', header: 'Payment-Authorization' as const,
  };
  const parsed = parseChallenge(serializeChallenge(challenge));
  assert.deepEqual(parsed, challenge);
});

test('a priced HTTP resource answers 402 with a Payment challenge and a free route stays free', async () => {
  const { gateway, get } = setup();
  const free = await gateway.handle(new Request('https://pay.example/free/summary'));
  assert.equal(free.status, 200);
  assert.equal(free.headers.get('www-authenticate'), null);

  const res = await get();
  assert.equal(res.status, 402);
  const header = res.headers.get('www-authenticate')!;
  assert.match(header, /^Payment /);
  const challenge = parseChallenge(header);
  assert.equal(challenge.realm, 'pay.example');
  assert.equal(challenge.method, 'sandbox');
  assert.equal(challenge.intent, 'charge');
  assert.ok(challenge.id && challenge.request && challenge.expires);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.match(res.headers.get('access-control-expose-headers')!, /Payment-Receipt/);
  const body = await res.json();
  assert.equal(body.error, 'payment_required');
  assert.equal(body.amount.minor, 1);
});

test('a valid credential releases the resource once with a receipt', async () => {
  const { get, credentialFor, deliveries } = setup();
  const first = await get();
  const credential = credentialFor(first.headers.get('www-authenticate')!);

  const paid = await get({ authorization: credential });
  assert.equal(paid.status, 200);
  assert.equal((await paid.json()).weather, 'sunny');
  const receipt = JSON.parse(Buffer.from(paid.headers.get('payment-receipt')!, 'base64url').toString('utf8'));
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.method, 'sandbox');
  assert.match(receipt.reference, /^mpp_sbx_/);
  assert.equal(deliveries(), 1);
});

test('a replay returns the first outcome and never delivers twice', async () => {
  const { get, credentialFor, deliveries } = setup();
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const first = await get({ authorization: credential });
  const second = await get({ authorization: credential });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('payment-receipt'), first.headers.get('payment-receipt'));
  assert.equal(deliveries(), 1);
});

test('a tampered proof is refused and delivers nothing', async () => {
  const { get, credentialFor, deliveries } = setup();
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const parsed = decodeCredential(credential);
  parsed.payload.proof = 'not-the-proof';
  const res = await get({ authorization: encodeCredential(parsed) });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'verification_failed');
  assert.equal(deliveries(), 0);
});

test('a challenge issued for another request is refused', async () => {
  const { mpp, get } = setup();
  const other = mpp.issue({ method: 'GET', path: '/paid/other', query: '' });
  const credential = encodeCredential({ challenge: serializeChallenge(other), payload: { proof: 'anything' } });
  const res = await get({ authorization: credential });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'request_mismatch');
});

test('an expired challenge is refused and a fresh challenge is offered', async () => {
  const clock = { now: Date.now() };
  const { get, credentialFor } = setup({ clock });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  clock.now += 301_000;
  const res = await get({ authorization: credential });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'expired');
  assert.match(res.headers.get('www-authenticate') ?? '', /^Payment /);
});

test('a challenge from another gateway (different key) is refused', async () => {
  const { mpp, get } = setup();
  const foreign = new Mpp({
    store: new MemoryStore(), realm: 'pay.example', challengeKey: 'another-key',
    methods: [new SandboxMppMethod('test-secret')], defaultMethod: 'sandbox',
  });
  const challenge = foreign.issue({ method: 'GET', path: '/paid/weather', query: '' });
  const credential = encodeCredential({ challenge: serializeChallenge(challenge), payload: { proof: 'x' } });
  const res = await get({ authorization: credential });
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'invalid_challenge');
  assert.ok(mpp);
});

test('application Bearer auth is preserved and payment uses its own field', async () => {
  const { get, credentialFor } = setup({ requireAuth: true });
  const anonymous = await get();
  assert.equal(anonymous.status, 401);

  const bearer = { authorization: 'Bearer ben-key' };
  const challenged = await get(bearer);
  assert.equal(challenged.status, 402);
  const header = challenged.headers.get('www-authenticate')!;
  assert.match(header, /header="Payment-Authorization"/);
  const credential = credentialFor(header);

  // A credential in Authorization would replace the application token: unauthenticated.
  const missing = await get({ authorization: credential });
  assert.equal(missing.status, 401);

  const paid = await get({ ...bearer, 'payment-authorization': credential });
  assert.equal(paid.status, 200);
  assert.ok(paid.headers.get('payment-receipt'));
});

test('MCP without a credential returns -32042 with the challenge; a credential in arguments is not accepted', async () => {
  const { callTool } = setup();
  const res = await callTool({ city: 'Mentor' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.error.code, -32042);
  assert.equal(body.error.message, 'Payment Required');
  assert.match(body.error.data.challenge, /^Payment /);

  const smuggled = await callTool({ city: 'Mentor', credential: body.error.data.challenge });
  assert.equal((await smuggled.json()).error.code, -32042);
});

test('MCP with a credential in _meta returns the result with a receipt and recovers on replay', async () => {
  const { callTool, credentialFor } = setup();
  const challenge = (await (await callTool({ city: 'Mentor' })).json()).error.data.challenge;
  const credential = credentialFor(challenge);

  const paid = await callTool({ city: 'Mentor' }, { 'org.paymentauth/credential': credential });
  const body = await paid.json();
  assert.ok(body.result, JSON.stringify(body));
  const receipt = body.result._meta['org.paymentauth/receipt'];
  assert.equal(receipt.status, 'success');

  const replay = await (await callTool({ city: 'Mentor' }, { 'org.paymentauth/credential': credential })).json();
  assert.equal(replay.result._meta['org.paymentauth/receipt'].reference, receipt.reference);
});

test('MCP with a bad credential returns -32043', async () => {
  const { callTool, credentialFor } = setup();
  const challenge = (await (await callTool({ city: 'Mentor' })).json()).error.data.challenge;
  const credential = decodeCredential(credentialFor(challenge));
  credential.payload.proof = 'wrong';
  const body = await (await callTool({ city: 'Mentor' }, { 'org.paymentauth/credential': encodeCredential(credential) })).json();
  assert.equal(body.error.code, -32043);
  assert.match(body.error.message, /verification failed/i);
});

test('a simulated method is labelled and a local receipt is not settlement', () => {
  const sandbox = new SandboxMppMethod();
  assert.equal(sandbox.capabilities().simulated, true);
  assert.throws(() => new Mpp({ store: new MemoryStore(), realm: 'x', challengeKey: 'k', methods: [sandbox], defaultMethod: 'nope' }), /not among the configured methods/);
});

test('MPP refuses a store without atomic add and compare-and-set', () => {
  const sandbox = new SandboxMppMethod();
  const options = { realm: 'x', challengeKey: 'k', methods: [sandbox], defaultMethod: 'sandbox' };
  const base = new MemoryStore();
  const without = (hidden: string): StateStore =>
    new Proxy(base, { get: (target, prop) => (prop === hidden ? undefined : Reflect.get(target, prop, target)) }) as StateStore;
  assert.throws(() => new Mpp({ ...options, store: without('compareAndSet') }), /require a StateStore with atomic add\(\) and compareAndSet\(\).*compareAndSet\(\)/);
  assert.throws(() => new Mpp({ ...options, store: without('add') }), /require a StateStore with atomic add\(\) and compareAndSet\(\).*add\(\)/);
  // The supported stores pass the same check.
  for (const store of [base, createSqliteStore(new DatabaseSync(':memory:'))]) new Mpp({ ...options, store });
});

test('concurrent verifications of one credential produce one delivery', async () => {
  const { get, credentialFor, deliveries } = setup();
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const [a, b] = await Promise.all([get({ authorization: credential }), get({ authorization: credential })]);
  assert.equal(deliveries(), 1);
  // One request delivers; the other either loses the race (402, in progress) or
  // arrives after the delivery was recorded and replays it (200). A slow store
  // (Postgres) makes the replay ordering common, so assert the invariant, not
  // the ordering: exactly one delivery and, when both succeed, one shared receipt.
  const statuses = [a.status, b.status].sort();
  assert.ok(statuses[0] === 200 && (statuses[1] === 200 || statuses[1] === 402), `unexpected statuses ${statuses.join(',')}`);
  if (statuses[1] === 200) assert.equal(a.headers.get('payment-receipt'), b.headers.get('payment-receipt'));
});

test('a 402 problem body uses the official problem codes', async () => {
  const { get } = setup();
  const res = await get();
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.type, 'https://paymentauth.org/problems/payment-required');
  assert.equal(body.title, 'Payment Required');
  assert.equal(body.status, 402);
});

test('the receipt encoder emits base64url JSON', () => {
  const value = encodeReceipt({ status: 'success', method: 'sandbox', timestamp: '2026-01-01T00:00:00.000Z', reference: 'r' });
  assert.deepEqual(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')), {
    status: 'success', method: 'sandbox', timestamp: '2026-01-01T00:00:00.000Z', reference: 'r',
  });
  assert.equal(new MppError('x', 'y').code, 'x');
});

test('a failed delivery after an accepted payment is retried without a second charge', async () => {
  let attempts = 0;
  const { get, credentialFor, deliveries } = setup({
    deliver: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('service down');
      return new Response('{"weather":"sunny"}', { status: 200 });
    },
  });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const first = await get({ authorization: credential });
  assert.equal(first.status, 502);
  const failed = await first.json();
  assert.equal(failed.error, 'delivery_failed');
  const receipt = first.headers.get('payment-receipt');
  assert.ok(receipt);
  assert.equal(deliveries(), 1);
  const second = await get({ authorization: credential });
  assert.equal(second.status, 200);
  assert.equal(await second.text(), '{"weather":"sunny"}');
  // The same receipt: the retry recovered the payment, it did not pay again.
  assert.equal(second.headers.get('payment-receipt'), receipt);
  assert.equal(deliveries(), 2);
});

test('an interrupted delivery is recoverable after its lease - without another charge', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const { get, credentialFor, store, deliveries } = setup({
    clock,
    leaseSeconds: 30,
    deliver: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('worker died mid-delivery');
      return new Response('{"weather":"sunny"}', { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const credential = credentialFor(challengeHeader);
  const first = await get({ authorization: credential });
  assert.equal(first.status, 502);
  // The retry crashed before it could record anything: the outcome stays
  // pending, as if the worker died mid-delivery.
  const outcome = await store.get<Record<string, unknown>>(`mpp:outcome:${challenge.id}`);
  assert.equal(outcome?.status, 'failed');
  await store.set(`mpp:outcome:${challenge.id}`, { ...outcome, status: 'pending', at: clock.now }, 360);
  // While the lease runs, a retry is told to wait - not to pay again.
  const early = await get({ authorization: credential });
  assert.equal(early.status, 402);
  // After the lease, the retry takes over and delivers - no new payment.
  clock.now += 31_000;
  const late = await get({ authorization: credential });
  assert.equal(late.status, 200);
  assert.equal(await late.text(), '{"weather":"sunny"}');
  assert.equal(deliveries(), 2);
});

test('a refund-review delivery is recorded durably and is not retried', async () => {
  const { get, credentialFor, deliveries } = setup({
    onDeliveryFailure: () => 'refund-review',
    deliver: () => { throw new Error('merchant gone'); },
  });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const first = await get({ authorization: credential });
  assert.equal(first.status, 502);
  assert.equal((await first.json()).error, 'refund_review');
  const second = await get({ authorization: credential });
  assert.equal(second.status, 402);
  assert.equal(deliveries(), 1);
});

test('a priced write is bound to its body: a credential for one payload cannot pay for another', async () => {
  const store = testStore();
  const sandbox = new SandboxMppMethod('test-secret');
  const mpp = new Mpp({ store, realm: 'pay.example', challengeKey: 'k', methods: [sandbox], defaultMethod: 'sandbox' });
  const gateway = createAgentGateway({ site: { name: 'Pay Co', url: 'https://pay.example' }, state: store });
  mountMpp(gateway, {
    mpp, store, path: '/paid/orders', method: 'POST', price: money(5, USD),
    deliver: () => new Response('{"ok":true}', { status: 200 }),
  });
  const post = (headers: Record<string, string>, body: string) =>
    gateway.handle(new Request('https://pay.example/paid/orders', { method: 'POST', headers, body }));
  const challengeHeader = (await post({}, '{"sku":"a"}')).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const credential = encodeCredential({ challenge: serializeChallenge(challenge), payload: sandbox.issue(challenge.id) });
  const other = await post({ authorization: credential }, '{"sku":"b"}');
  assert.equal(other.status, 402);
  const ok = await post({ authorization: credential }, '{"sku":"a"}');
  assert.equal(ok.status, 200);
});

test('the sandbox MPP method needs an explicit secret in production', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => new SandboxMppMethod(), /explicit secret in production/);
    assert.ok(new SandboxMppMethod('explicit-secret'));
  } finally {
    process.env.NODE_ENV = previous;
  }
});

// ── PAY-7: recovery claims, ownership and replay ─────────────────────

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

test('PAY-7: concurrent retries after one failed attempt produce one recovery and one effect', async () => {
  let attempts = 0;
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, deliveries } = setup({
    leaseSeconds: 30,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('service down');
      if (attempts === 2) { inside.resolve(); await release.promise; }
      return new Response(JSON.stringify({ weather: 'sunny' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challengeHeader);
  const failed = await get({ authorization: credential });
  assert.equal(failed.status, 502);
  const receipt = failed.headers.get('payment-receipt')!;
  const first = get({ authorization: credential });
  await inside.promise;
  const second = await get({ authorization: credential });
  release.resolve();
  const recovered = await first;
  assert.equal(recovered.status, 200);
  const body = await recovered.text();
  assert.equal(second.status, 402);
  assert.equal((await second.json()).error, 'in_progress');
  // One failed attempt plus exactly one recovery: never two effects.
  assert.equal(deliveries(), 2);
  // Stable replay: the same body and the same receipt, no third delivery.
  const replay = await get({ authorization: credential });
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), body);
  assert.equal(replay.headers.get('payment-receipt'), receipt);
  assert.equal(deliveries(), 2);
});

test('PAY-7: MCP recovery after a crashed worker is claimed once and replayed stably', async () => {
  const clock = { now: 1_000_000 };
  let calls = 0;
  const inside = deferred();
  const release = deferred();
  const { callTool, credentialFor, store } = setup({
    clock,
    leaseSeconds: 30,
    mcpDeliver: async () => {
      calls += 1;
      if (calls === 1) throw new Error('tool crashed');
      if (calls === 2) { inside.resolve(); await release.promise; }
      return { data: { attempt: calls } };
    },
  });
  const challengeHeader = (await (await callTool({ city: 'Mentor' })).json()).error.data.challenge as string;
  const challenge = parseChallenge(challengeHeader);
  const credential = credentialFor(challengeHeader);
  const meta = { 'org.paymentauth/credential': credential };
  const failed = await callTool({ city: 'Mentor' }, meta);
  const failedBody = await failed.json();
  assert.ok(failedBody.result?._meta?.['org.paymentauth/receipt']);
  // A worker died mid-delivery: the outcome is pending under a stale claim,
  // and its lease marker is stale too - a crashed worker stops renewing.
  const outcome = await store.get<Record<string, unknown>>(`mpp:outcome:${challenge.id}`);
  await store.set(`mpp:outcome:${challenge.id}`, {
    ...outcome, status: 'pending', at: clock.now - 31_000, claim: { token: 'crashed-worker', at: clock.now - 31_000 },
  }, 360);
  await store.set(`mpp:claim:${challenge.id}`, { token: 'crashed-worker', at: clock.now - 31_000 }, 360);
  const first = callTool({ city: 'Mentor' }, meta);
  await inside.promise;
  const second = await callTool({ city: 'Mentor' }, meta);
  release.resolve();
  const recovered = await first;
  assert.equal((await recovered.json()).result?.data?.attempt, 2);
  assert.equal((await second.json()).error?.code, -32603);
  assert.equal(calls, 2);
  const replay = await callTool({ city: 'Mentor' }, meta);
  assert.equal((await replay.json()).result?.data?.attempt, 2);
  assert.equal(calls, 2);
});

test('PAY-7: a delivery that outlives its lease keeps its claim - a retry waits, never repeats it', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, store } = setup({
    clock,
    leaseSeconds: 0.3,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) { inside.resolve(); await release.promise; }
      return new Response(JSON.stringify({ attempt: attempts }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const credential = credentialFor(challengeHeader);
  const headers: Record<string, string> = Object.fromEntries([['authorization', credential]]);
  const first = get(headers);
  await inside.promise;
  // The fulfillment runs far past its lease on the clock.
  clock.now += 5_000;
  // The heartbeat renews the claim marker at the current time; wait for that renewal.
  let renewed: Record<string, any> | undefined;
  for (let i = 0; i < 40; i += 1) {
    renewed = await store.get<Record<string, any>>(`mpp:claim:${challenge.id}`);
    if (renewed?.at === clock.now) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(renewed?.at, clock.now, 'the heartbeat renewed the claim');
  // A retry arrives while the delivery is still live: it is told to wait, and
  // the still-running delivery is never re-executed.
  const retry = await get(headers);
  assert.equal(retry.status, 402);
  assert.equal((await retry.json()).error, 'in_progress');
  release.resolve();
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal((await done.json()).attempt, 1);
  assert.equal(attempts, 1);
});

test('PAY-7: a restart recovers under a new claim and a late worker cannot overwrite it', async () => {
  const store = testStore();
  const clock = { now: 1_000_000 };
  const sandbox = new SandboxMppMethod('test-secret');
  const options = {
    store, realm: 'pay.example', challengeKey: 'k', methods: [sandbox], defaultMethod: 'sandbox',
    ttlSeconds: 300, leaseSeconds: 30, now: () => clock.now,
  };
  const mpp1 = new Mpp(options);
  const request = { tool: 'weather', arguments: { city: 'Mentor' } };
  const challenge = mpp1.issue(request);
  const credential = encodeCredential({ challenge: serializeChallenge(challenge), payload: sandbox.issue(challenge.id) });
  const v1 = await mpp1.verify(credential, { request });
  assert.ok(v1.claim);
  // The worker dies before recording; its claim expires.
  clock.now += 31_000;
  const mpp2 = new Mpp(options); // a restarted process over the same durable outcome
  const v2 = await mpp2.verify(credential, { request });
  assert.equal(v2.recovered, true);
  assert.ok(v2.claim);
  assert.notEqual(v2.claim, v1.claim);
  // The late worker's completion write is refused: it no longer owns the claim.
  assert.equal(await mpp1.record(v1, { body: 'stale' }), false);
  assert.equal((await mpp2.outcome(challenge.id))?.status, 'pending');
  // The current owner completes; a late failure write cannot undo it either.
  assert.equal(await mpp2.record(v2, { body: 'fresh' }), true);
  assert.equal(await mpp1.fail(v1, new Error('late')), false);
  const done = await mpp2.outcome(challenge.id);
  assert.equal(done?.status, 'delivered');
  assert.equal(done?.delivered.body, 'fresh');
});

test('PAY-7: concurrent first presentations run the payment method once', async () => {
  const store = testStore();
  const sandbox = new SandboxMppMethod('test-secret');
  let verifications = 0;
  const counting = {
    capabilities: () => sandbox.capabilities(),
    verify: (input: { challenge: ReturnType<typeof parseChallenge>; payload: Record<string, unknown> }) => {
      verifications += 1;
      return sandbox.verify(input);
    },
  };
  const mpp = new Mpp({ store, realm: 'pay.example', challengeKey: 'k', methods: [counting], defaultMethod: 'sandbox' });
  const gateway = createAgentGateway({ site: { name: 'Pay Co', url: 'https://pay.example' }, state: store });
  let deliveries = 0;
  mountMpp(gateway, {
    mpp, store, path: '/paid/weather', price: money(1, USD), auth: false,
    deliver: () => { deliveries += 1; return new Response('ok', { status: 200 }); },
  });
  const get = (headers: Record<string, string> = {}) =>
    gateway.handle(new Request('https://pay.example/paid/weather', { headers }));
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const credential = encodeCredential({ challenge: serializeChallenge(challenge), payload: sandbox.issue(challenge.id) });
  const [a, b] = await Promise.all([get({ authorization: credential }), get({ authorization: credential })]);
  assert.equal(verifications, 1);
  assert.equal(deliveries, 1);
  assert.deepEqual([a.status, b.status].sort(), [200, 402]);
});

test('PAY-7: private exception text never reaches an HTTP caller or the durable record', async () => {
  const marker = 'INTERNAL_MARKER_7f3a9c';
  let attempts = 0;
  const { get, credentialFor, store } = setup({
    deliver: () => {
      attempts += 1;
      if (attempts === 1) throw new Error(`provider declined: ${marker} sk_live_secret`);
      return new Response('{"weather":"sunny"}', { status: 200 });
    },
  });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const failed = await get({ authorization: credential });
  assert.equal(failed.status, 502);
  const text = await failed.text();
  assert.ok(!text.includes(marker), 'the HTTP response must not disclose the exception text');
  assert.ok(!text.includes('sk_live_secret'), 'the HTTP response must not disclose provider secrets');
  const parsed = JSON.parse(text);
  assert.equal(parsed.error, 'delivery_failed');
  assert.match(parsed.detail, /Retry with the same credential/);
  assert.ok(parsed.receipt?.reference, 'the error links the receipt');
  assert.ok(failed.headers.get('payment-receipt'), 'the receipt travels as a header');
  const stored = async (): Promise<string> => {
    const values: unknown[] = [];
    for (const key of await store.list('mpp:')) values.push(await store.get(key));
    return JSON.stringify(values);
  };
  assert.ok(!(await stored()).includes(marker), 'the durable record must not persist the exception text');
  // Same credential again: the payment is recovered, never repeated, and the
  // marker still appears nowhere.
  const second = await get({ authorization: credential });
  assert.equal(second.status, 200);
  assert.ok(!(await second.text()).includes(marker));
  assert.ok(!(await stored()).includes(marker), 'replay must not persist the exception text either');
});

test('PAY-7: private exception text never reaches an MCP caller or the durable record', async () => {
  const marker = 'INTERNAL_MARKER_7f3a9c';
  const { callTool, credentialFor, store } = setup({
    mcpDeliver: () => { throw new Error(`tool exploded: ${marker}`); },
  });
  const challenge = (await (await callTool({ city: 'Mentor' })).json()).error.data.challenge;
  const credential = credentialFor(challenge);
  const meta = { 'org.paymentauth/credential': credential };
  const failed = JSON.stringify(await (await callTool({ city: 'Mentor' }, meta)).json());
  assert.ok(!failed.includes(marker), 'the MCP response must not disclose the exception text');
  for (const key of await store.list('mpp:')) {
    assert.ok(!JSON.stringify(await store.get(key)).includes(marker), `stored ${key} must not persist the exception text`);
  }
  const replay = JSON.stringify(await (await callTool({ city: 'Mentor' }, meta)).json());
  assert.ok(!replay.includes(marker), 'replay must not disclose the exception text');
});

test('PAY-7: a payment method error is not disclosed to the caller', async () => {
  const marker = 'INTERNAL_MARKER_7f3a9c';
  const { get, credentialFor } = setup({ methodError: new Error(`declined at provider: ${marker}`) });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const credential = credentialFor(challenge);
  const res = await get({ authorization: credential });
  assert.equal(res.status, 402);
  const text = await res.text();
  assert.ok(!text.includes(marker), 'the method error must not be republished');
  const parsed = JSON.parse(text);
  assert.equal(parsed.error, 'in_progress');
  assert.match(parsed.detail, /same credential/i);
  assert.equal(parsed.challenge, undefined);
  assert.equal(res.headers.get('www-authenticate'), null);
});

// ── PAY-7: the fulfillment claim covers the body and the durable record ──
// One accepted payment, one delivery - even when the handler returns a
// Response before its body finishes, or the worker loses its claim.

/** A Response whose body only arrives when the test releases it. The stream
 *  starts when the handler runs, so `started` means the delivery is in flight. */
const slowBody = (text: string) => {
  const started = deferred();
  const release = deferred();
  const response = () => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      started.resolve();
      await release.promise;
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/plain' } });
  return { response, started: started.promise, release: () => release.resolve() };
};

const waitFor = async (check: () => boolean | Promise<boolean>, what: string, attempts = 150) => {
  for (let i = 0; i < attempts; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('PAY-7: the claim stays renewed while a slow HTTP response body is consumed', async () => {
  const clock = { now: 1_000_000 };
  const stalled = slowBody('sample 1');
  let attempts = 0;
  const { get, credentialFor, store } = setup({
    clock,
    leaseSeconds: 0.3,
    deliver: () => {
      attempts += 1;
      return attempts === 1 ? stalled.response() : new Response('sample 2', { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await stalled.started;
  // The handler has returned a Response, but its body is still unread and the
  // lease runs out on the clock.
  clock.now += 5_000;
  await waitFor(async () => (await store.get<Record<string, any>>(`mpp:claim:${challenge.id}`))?.at === clock.now, 'the renewed claim');
  // A retry arrives mid-body: it waits for the claim, it never delivers again.
  const retry = await get(headers);
  assert.equal(retry.status, 402);
  assert.equal((await retry.json()).error, 'in_progress');
  stalled.release();
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal(await done.text(), 'sample 1');
  // The replay is the same content - one acceptance, one delivery.
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), 'sample 1');
  assert.equal(attempts, 1);
});

test('PAY-7: a body that breaks mid-stream is a paid delivery failure, not a new payment', async () => {
  let attempts = 0;
  const { get, credentialFor } = setup({
    deliver: () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            controller.error(new Error('stream broke'));
          },
        }), { status: 200 });
      }
      return new Response('complete', { status: 200 });
    },
  });
  const challenge = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challenge) };
  const failed = await get(headers);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error, 'delivery_failed');
  assert.ok(failed.headers.get('payment-receipt'), 'the failure still carries the receipt');
  // Same credential again: recovered under the same challenge - no 402.
  const retry = await get(headers);
  assert.equal(retry.status, 200);
  assert.equal(await retry.text(), 'complete');
  assert.equal(attempts, 2);
});

test('PAY-7: the claim stays renewed through an MCP completion and the result is recorded once', async () => {
  const clock = { now: 1_000_000 };
  const inside = deferred();
  const release = deferred();
  let calls = 0;
  const { callTool, credentialFor, store } = setup({
    clock,
    leaseSeconds: 0.3,
    mcpDeliver: async () => {
      calls += 1;
      if (calls === 1) { inside.resolve(); await release.promise; }
      return { data: { attempt: calls } };
    },
  });
  const challenge = (await (await callTool({ city: 'Mentor-renewal' })).json()).error.data.challenge;
  const meta = { 'org.paymentauth/credential': credentialFor(challenge) };
  const first = callTool({ city: 'Mentor-renewal' }, meta);
  await inside.promise;
  clock.now += 5_000;
  const id = parseChallenge(challenge).id;
  await waitFor(async () => (await store.get<Record<string, any>>(`mpp:claim:${id}`))?.at === clock.now, 'the renewed MCP claim');
  const retry = await callTool({ city: 'Mentor-renewal' }, meta);
  assert.equal((await retry.json()).error?.code, -32603);
  release.resolve();
  const done = await first;
  assert.equal((await done.json()).result?.data?.attempt, 1);
  const replay = await callTool({ city: 'Mentor-renewal' }, meta);
  assert.equal((await replay.json()).result?.data?.attempt, 1);
  assert.equal(calls, 1);
});

/** A store whose first `delivered` compare-and-set stalls like a slow disk:
 *  reads, renewals and unrelated writes stay available while it is pending. */
const delayedDeliveredWrite = (inner: StateStore) => {
  const hit = deferred();
  const gate = deferred();
  let delayed = false;
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: unknown, next: Record<string, unknown>, ttl?: number) => {
          if (!delayed && next?.status === 'delivered') {
            delayed = true;
            hit.resolve();
            await gate.promise;
          }
          return target.compareAndSet!(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, persisting: hit.promise, release: () => gate.resolve() };
};

test('PAY-7: a delayed HTTP completion write keeps the claim - retry waits, one delivery', async () => {
  const clock = { now: 1_000_000 };
  const inner = testStore();
  const slow = delayedDeliveredWrite(inner);
  let attempts = 0;
  const { get, credentialFor } = setup({
    clock,
    leaseSeconds: 0.3,
    store: slow.store,
    deliver: () => {
      attempts += 1;
      return new Response(`sample ${attempts}`, { status: 200 });
    },
  });
  const challenge = parseChallenge((await get()).headers.get('www-authenticate')!);
  const headers = { authorization: credentialFor(serializeChallenge(challenge)) };
  const first = get(headers);
  await slow.persisting;
  // The outcome write is stalled; the lease runs out on the clock. Renewals
  // must keep the claim alive until the write is durable.
  clock.now += 5_000;
  await waitFor(async () => (await inner.get<Record<string, any>>(`mpp:claim:${challenge.id}`))?.at === clock.now, 'the renewed claim during the delayed write');
  const retry = await get(headers);
  assert.equal(retry.status, 402);
  assert.equal((await retry.json()).error, 'in_progress');
  slow.release();
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal(await done.text(), 'sample 1');
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), 'sample 1');
  assert.equal(attempts, 1);
});

test('PAY-7: a delayed MCP completion write keeps the claim - retry waits, one call', async () => {
  const clock = { now: 1_000_000 };
  const inner = testStore();
  const slow = delayedDeliveredWrite(inner);
  let calls = 0;
  const { callTool, credentialFor } = setup({
    clock,
    leaseSeconds: 0.3,
    store: slow.store,
    mcpDeliver: async () => ({ data: { attempt: ++calls } }),
  });
  const challenge = (await (await callTool({ city: 'Mentor-slow-write' })).json()).error.data.challenge;
  const meta = { 'org.paymentauth/credential': credentialFor(challenge) };
  const first = callTool({ city: 'Mentor-slow-write' }, meta);
  await slow.persisting;
  clock.now += 5_000;
  await waitFor(async () => (await inner.get<Record<string, any>>(`mpp:claim:${parseChallenge(challenge).id}`))?.at === clock.now, 'the renewed MCP claim during the delayed write');
  const retry = await callTool({ city: 'Mentor-slow-write' }, meta);
  assert.equal((await retry.json()).error?.code, -32603);
  slow.release();
  const done = await first;
  assert.equal((await done.json()).result?.data?.attempt, 1);
  const replay = await callTool({ city: 'Mentor-slow-write' }, meta);
  assert.equal((await replay.json()).result?.data?.attempt, 1);
  assert.equal(calls, 1);
});

test('PAY-7: a worker that lost its claim serves the recorded outcome, never its own body', async () => {
  const clock = { now: 1_000_000 };
  let failures = false;
  const inner = testStore();
  // Renewal writes fail while `failures` is set: the worker keeps running but
  // can no longer prove it owns the claim.
  // The Mpp binds compareAndSet once at construction, so the wrapper must be
  // returned for every access and check the flag when it is CALLED.
  const lossy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: unknown, next: unknown, ttl?: number) =>
          failures ? false : target.compareAndSet!(key, prior, next, ttl);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const stalled = slowBody('sample 1');
  const { get, credentialFor, sandbox, nonce } = setup({
    clock,
    leaseSeconds: 0.3,
    store: lossy,
    deliver: () => stalled.response(),
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await stalled.started;
  // Renewals fail; after the lost renewal the worker stops renewing.
  failures = true;
  clock.now += 5_000;
  await new Promise((resolve) => setTimeout(resolve, 400));
  failures = false;
  // A second worker on the SAME store takes over the expired claim and
  // completes the fulfillment with different content.
  const mpp2 = new Mpp({
    store: inner, realm: 'pay.example', challengeKey: 'server-challenge-key',
    methods: [sandbox], defaultMethod: 'sandbox', ttlSeconds: 300, leaseSeconds: 0.3,
    now: () => clock.now,
  });
  const request = { method: 'GET', path: '/paid/weather', query: `?case=${nonce}`, amount: { minor: 1, currency: 'USD', decimals: 2 } };
  const v2 = await mpp2.verify(credentialFor(challengeHeader), { request });
  assert.equal(v2.recovered, true);
  assert.equal(await mpp2.record(v2, { status: 200, body: 'sample 2', headers: {} }), true);
  // The first worker finishes its body late: its write is refused and it must
  // serve the recorded outcome rather than its own conflicting content.
  stalled.release();
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal(await done.text(), 'sample 2');
  const replay = await get(headers);
  assert.equal(await replay.text(), 'sample 2');
});

test('PAY-7: an MCP worker that lost its claim serves the recorded result, never its own', async () => {
  const clock = { now: 1_000_000 };
  let failures = false;
  const inner = testStore();
  // The Mpp binds compareAndSet once at construction, so the wrapper must be
  // returned for every access and check the flag when it is CALLED.
  const lossy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: unknown, next: unknown, ttl?: number) =>
          failures ? false : target.compareAndSet!(key, prior, next, ttl);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const inside = deferred();
  const release = deferred();
  const { callTool, credentialFor, sandbox } = setup({
    clock,
    leaseSeconds: 0.3,
    store: lossy,
    mcpDeliver: async () => {
      inside.resolve();
      await release.promise;
      return { data: { attempt: 1 } };
    },
  });
  const challenge = (await (await callTool({ city: 'Mentor-takeover' })).json()).error.data.challenge;
  const meta = { 'org.paymentauth/credential': credentialFor(challenge) };
  const first = callTool({ city: 'Mentor-takeover' }, meta);
  await inside.promise;
  failures = true;
  clock.now += 5_000;
  await new Promise((resolve) => setTimeout(resolve, 400));
  failures = false;
  // The last successful renewal set the claim to the then-current time; time
  // passes once more so the claim is genuinely expired.
  clock.now += 5_000;
  const mpp2 = new Mpp({
    store: inner, realm: 'pay.example', challengeKey: 'server-challenge-key',
    methods: [sandbox], defaultMethod: 'sandbox', ttlSeconds: 300, leaseSeconds: 0.3,
    now: () => clock.now,
  });
  // mountMpp binds the tool request plus the amount into the challenge.
  const request = JSON.parse(Buffer.from(parseChallenge(challenge).request, 'base64url').toString());
  assert.ok(request.argumentsHash && !request.arguments);
  const v2 = await mpp2.verify(credentialFor(challenge), { request });
  assert.equal(v2.recovered, true);
  assert.equal(await mpp2.record(v2, { data: { attempt: 2 } }), true);
  release.resolve();
  const done = await first;
  assert.equal((await done.json()).result?.data?.attempt, 2);
  const replay = await callTool({ city: 'Mentor-takeover' }, meta);
  assert.equal((await replay.json()).result?.data?.attempt, 2);
});

// ── MPP-1: the heartbeat lives inside the ownership lifetime ────────
// Every exit path - delivery error, a throwing failure hook, a refusing
// store, serialization - must stop the renewal and leave a recoverable
// outcome. No renewal survives the response.

/** Counts what a store actually wrote: renewals of the claim marker, any
 *  renewal written onto the outcome record itself, and completion attempts. */
const instrumented = (inner: StateStore) => {
  const stats = { markerRenewals: 0, outcomeRenewals: 0, completionAttempts: 0, completionMisses: 0, failureAttempts: 0, failureMisses: 0 };
  const write = inner.compareAndSet!.bind(inner);
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          const outcomeKey = String(key).startsWith('mpp:outcome:');
          const completing = outcomeKey && next?.status === 'delivered';
          const failing = outcomeKey && next?.status !== undefined && next.status !== 'pending';
          if (completing) stats.completionAttempts += 1;
          if (failing) stats.failureAttempts += 1;
          const ok = await write(key, prior, next, ttl);
          if (String(key).startsWith('mpp:claim:') && ok && prior?.token === next?.token) stats.markerRenewals += 1;
          if (outcomeKey && ok && prior?.status === 'pending' && next?.status === 'pending' && prior?.claim?.token === next?.claim?.token) {
            assert.deepEqual(next, prior, 'renewal may extend the TTL but must never change the outcome');
            stats.outcomeRenewals += 1;
          }
          if (completing && !ok) stats.completionMisses += 1;
          if (failing && !ok) stats.failureMisses += 1;
          return ok;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, stats };
};

test('MPP-1: a throwing onDeliveryFailure still stops the heartbeat and parks the payment for refund review', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const { mpp, get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: () => { throw new Error('upstream secret-detail'); },
    onDeliveryFailure: () => { throw new Error('hook secret-detail'); },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const headers = { authorization: credentialFor(challengeHeader) };
  const res = await get(headers);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, 'refund_review');
  assert.ok(!JSON.stringify(body).includes('secret-detail'), 'internal exception text is never published');
  assert.match(body.detail, /do not pay again/i);
  const receipt = res.headers.get('payment-receipt');
  assert.ok(receipt, 'the receipt is preserved');
  const renewalsAtReturn = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(stats.markerRenewals, renewalsAtReturn, 'no renewal after the response');
  const outcome = await inner.get<Record<string, any>>(`mpp:outcome:${challenge.id}`);
  assert.equal(outcome?.status, 'refund-review');
  assert.ok(outcome?.receipt, 'the outcome keeps the receipt');
  // The same credential again: the outcome is served, never a second payment
  // and never a second delivery.
  const retry = await get(headers);
  assert.equal(retry.status, 402);
  const retryBody = await retry.json();
  assert.equal(retryBody.error, 'verification_failed');
  assert.match(retryBody.detail, /refund review/i);
  assert.equal(retry.headers.get('payment-receipt'), receipt);
  assert.equal(deliveries(), 1);
  assert.equal(mpp.outcome(challenge.id) !== undefined, true);
});

test('MPP-1: MCP - a throwing onDeliveryFailure stops the heartbeat and parks the payment', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const { callTool, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store,
    mcpDeliver: () => { throw new Error('tool secret-detail'); },
    onDeliveryFailure: () => { throw new Error('hook secret-detail'); },
  });
  const challengeHeader = (await (await callTool({ city: 'Mentor' })).json()).error.data.challenge;
  const meta = { 'org.paymentauth/credential': credentialFor(challengeHeader) };
  const res = await callTool({ city: 'Mentor' }, meta);
  const body = await res.json();
  assert.equal(body.result?.isError, true);
  const text = JSON.stringify(body);
  assert.ok(!text.includes('secret-detail'));
  assert.match(body.result.content[0].text, /do not pay again/i);
  assert.ok(body.result._meta['org.paymentauth/receipt']);
  const renewalsAtReturn = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(stats.markerRenewals, renewalsAtReturn, 'no renewal after the response');
  const outcome = await inner.get<Record<string, any>>(`mpp:outcome:${parseChallenge(challengeHeader).id}`);
  assert.equal(outcome?.status, 'refund-review');
  const retry = await callTool({ city: 'Mentor' }, meta);
  const retryBody = await retry.json();
  assert.equal(retryBody.error?.data?.error, 'verification_failed');
  assert.match(retryBody.error?.data?.detail, /refund review/i);
});

test('MPP-1: a failed outcome that cannot be persisted is bounded and never renewed afterwards', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const write = store.compareAndSet!.bind(store);
  let refuse = false;
  let refusals = 0;
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: unknown, next: Record<string, any>, ttl?: number) => {
          if (refuse && String(key).startsWith('mpp:outcome:') && next?.status !== 'pending') { refusals += 1; throw new Error('store down'); }
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store: refusing,
    deliver: () => { throw new Error('service down'); },
    onDeliveryFailure: () => 'failed',
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  refuse = true;
  const started = Date.now();
  const res = await get(headers);
  const elapsed = Date.now() - started;
  refuse = false;
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'in_progress');
  assert.ok(res.headers.get('payment-receipt'));
  assert.ok(elapsed < 5_000, `bounded (${elapsed}ms), not an unbounded retry`);
  assert.ok(refusals > 1, 'it did retry before giving up');
  const renewalsAtReturn = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(stats.markerRenewals, renewalsAtReturn, 'no renewal after the response');
});

test('MPP-1: a successful delivery that cannot be persisted is bounded, never a second delivery in its own lifetime', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store } = instrumented(inner);
  let refuse = true;
  const refusing = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: unknown, next: Record<string, any>, ttl?: number) => {
          if (refuse && String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') throw new Error('store down');
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store: refusing,
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const started = Date.now();
  const res = await get(headers);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'in_progress');
  assert.ok(res.headers.get('payment-receipt'));
  assert.ok(elapsed < 5_000, `bounded (${elapsed}ms)`);
  assert.equal(deliveries(), 1);
  // While the claim is fresh nothing delivers again: the retry waits.
  refuse = false;
  const retry = await get(headers);
  assert.equal(retry.status, 402);
  assert.equal((await retry.json()).error, 'in_progress');
  assert.equal(deliveries(), 1);
  // Downstream exactly-once across a crash here depends on fulfillmentId
  // idempotency - documented, not claimed.
  assert.equal(parseChallenge(challengeHeader).id.length > 0, true);
});

test('MPP-1: an ownership loss ends the renewal and serves the owner outcome', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const inside = deferred();
  const release = deferred();
  const { mpp, get, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => { inside.resolve(); await release.promise; return new Response('late', { status: 200 }); },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const challenge = parseChallenge(challengeHeader);
  const headers = { authorization: credentialFor(challengeHeader) };
  const late = get(headers);
  await inside.promise;
  // A legitimate takeover: the claim expired and another worker took it.
  const prior = await inner.get<Record<string, any>>(`mpp:outcome:${challenge.id}`);
  await inner.compareAndSet!(`mpp:outcome:${challenge.id}`, prior, { ...prior, status: 'pending', at: undefined, claim: { token: 'worker-b', at: clock.now } }, 360);
  await inner.set(`mpp:claim:${challenge.id}`, { token: 'worker-b', at: clock.now }, 360);
  const takenOver = { challenge, receipt: prior!.receipt, claim: 'worker-b' } as any;
  const winner = { status: 200, body: 'winner-b', headers: { 'content-type': 'text/plain' } };
  assert.equal(await mpp.record(takenOver, winner), true);
  release.resolve();
  const done = await late;
  // The late worker serves the owner's outcome - never its own content.
  assert.equal(done.status, 200);
  assert.equal(await done.text(), 'winner-b');
  assert.equal(stats.completionAttempts, 1, 'only the owner ever wrote a completion');
  const final = await inner.get<Record<string, any>>(`mpp:outcome:${challenge.id}`);
  assert.equal(final?.status, 'delivered');
  assert.deepEqual(final?.delivered, winner);
});

test('MPP-1: no heartbeat renewal survives a completed HTTP response', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const { get, credentialFor } = setup({ clock, leaseSeconds: 0.3, store });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const res = await get({ authorization: credentialFor(challengeHeader) });
  assert.equal(res.status, 200);
  await res.text();
  const renewalsAtReturn = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(stats.markerRenewals, renewalsAtReturn, 'no renewal after the response');
});

// ── MPP-2: completion cannot starve behind its own heartbeat ────────
// Renewals move the claim marker, never the outcome record: a completion
// write can no longer lose a compare-and-set to the owner's own heartbeat.

test('MPP-2: repeated slow completion writes still land - one attempt, no misses, heartbeat separate', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const gated = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          // Slower than the 100 ms heartbeat interval, five times over.
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') await new Promise((resolve) => setTimeout(resolve, 160));
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({ clock, leaseSeconds: 0.3, store: gated });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const res = await get(headers);
  assert.equal(res.status, 200);
  assert.equal(await res.text() !== undefined, true);
  assert.equal(deliveries(), 1);
  assert.equal(stats.completionAttempts, 1, 'the completion landed on its first write');
  assert.equal(stats.completionMisses, 0);
  assert.ok(stats.outcomeRenewals > 0, 'the heartbeat extended the unchanged outcome lifetime');
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(deliveries(), 1);
});

test('MPP-2: a completion parked across several heartbeat intervals still lands', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const parked = deferred();
  const gate = deferred();
  const gated = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') {
            parked.resolve();
            await gate.promise;
          }
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor } = setup({ clock, leaseSeconds: 0.3, store: gated });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const pending = get(headers);
  await parked.promise;
  const renewalsAtPark = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(stats.markerRenewals > renewalsAtPark, 'the heartbeat kept renewing while the write was parked');
  gate.resolve();
  const done = await pending;
  assert.equal(done.status, 200);
  assert.equal(stats.completionMisses, 0);
  assert.ok(stats.outcomeRenewals > 0, 'the heartbeat extended the unchanged outcome lifetime');
});

test('MPP-2: a parked failure write is not starved by the heartbeat either', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const parked = deferred();
  const gate = deferred();
  const gated = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'failed') {
            parked.resolve();
            await gate.promise;
          }
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store: gated,
    deliver: () => { throw new Error('service down'); },
    onDeliveryFailure: () => 'failed',
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const pending = get(headers);
  await parked.promise;
  const renewalsAtPark = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(stats.markerRenewals > renewalsAtPark, 'the heartbeat kept renewing while the failure write was parked');
  gate.resolve();
  const res = await pending;
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'delivery_failed');
  assert.equal(stats.failureMisses, 0);
});

test('MPP-2: a temporary storage failure on completion recovers within the same request', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store } = instrumented(inner);
  let failures = 2;
  const flaky = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered' && failures > 0) {
            failures -= 1;
            throw new Error('temporary store failure');
          }
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({ clock, leaseSeconds: 0.3, store: flaky });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const res = await get({ authorization: credentialFor(challengeHeader) });
  assert.equal(res.status, 200);
  assert.equal(failures, 0, 'the retries covered the transient failures');
  assert.equal(deliveries(), 1, 'never a second delivery');
});

test('MPP-2: a permanent storage failure on completion is bounded and leaves a recoverable pending outcome', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  let attempts = 0;
  const gated = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') { attempts += 1; throw new Error('store down'); }
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({ clock, leaseSeconds: 0.3, store: gated });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const started = Date.now();
  const res = await get(headers);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error, 'in_progress');
  assert.ok(elapsed < 5_000, `bounded (${elapsed}ms)`);
  assert.ok(attempts > 1, 'it retried, bounded');
  assert.equal(deliveries(), 1);
  const renewalsAtReturn = stats.markerRenewals;
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(stats.markerRenewals, renewalsAtReturn, 'no renewal after the response');
});

test('MPP-2: MCP - a completion delayed past the heartbeat still lands once', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store } = instrumented(inner);
  const gated = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') await new Promise((resolve) => setTimeout(resolve, 160));
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  let calls = 0;
  const { callTool, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store: gated,
    mcpDeliver: async () => { calls += 1; return { data: { attempt: calls } }; },
  });
  const challengeHeader = (await (await callTool({ city: 'Mentor-slow-mcp' })).json()).error.data.challenge;
  const meta = { 'org.paymentauth/credential': credentialFor(challengeHeader) };
  const res = await callTool({ city: 'Mentor-slow-mcp' }, meta);
  assert.equal((await res.json()).result?.data?.attempt, 1);
  assert.equal(calls, 1);
});

// ── MPP-3: the lease transition is conditional on the observed lease ─
// A takeover must be conditional on the exact lease value it observed: a
// renewal that lands in between changes that value, so a retry holding an
// old read can never acquire ownership from an active worker.

/** A queue that parks selected store operations until released. */
const parkedOps = () => {
  let armed = false;
  const waiters: Array<() => void> = [];
  return {
    arm(on = true) { armed = on; },
    get waiting() { return waiters.length; },
    async hold() {
      if (!armed) return;
      await new Promise<void>((resolve) => waiters.push(resolve));
    },
    release(count = 1) {
      for (let i = 0; i < count; i += 1) waiters.shift()?.();
    },
    drain() {
      armed = false;
      while (waiters.length > 0) waiters.shift()?.();
    },
  };
};

/** A store whose claim-marker reads, renewals and takeovers can be parked. */
const parkedStore = (inner: StateStore) => {
  const reads = parkedOps();
  const renewals = parkedOps();
  const takeovers = parkedOps();
  const stats = { renewals: 0, takeovers: 0 };
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return async (key: string) => {
          const value = await target.get(key);
          if (String(key).startsWith('mpp:claim:')) await reads.hold();
          return value;
        };
      }
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          const marker = String(key).startsWith('mpp:claim:');
          const renewal = marker && prior?.token === next?.token;
          if (renewal) await renewals.hold();
          else if (marker) await takeovers.hold();
          const ok = await target.compareAndSet!(key, prior, next, ttl);
          if (ok && renewal) stats.renewals += 1;
          if (ok && marker && !renewal) stats.takeovers += 1;
          return ok;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, reads, renewals, takeovers, stats };
};

/** Leave one payment as a crashed worker would: a pending outcome and claim marker, both stale. */
const crash = async (store: StateStore, id: string, at: number) => {
  const outcome = await store.get<Record<string, any>>(`mpp:outcome:${id}`);
  await store.set(`mpp:outcome:${id}`, { ...outcome, status: 'pending', error: undefined, at, claim: { token: 'crashed-worker', at } }, 360);
  await store.set(`mpp:claim:${id}`, { token: 'crashed-worker', at }, 360);
};

test('MPP-3: a delayed claim-marker read cannot authorize a takeover', async () => {
  const clock = { now: 1_000_000 };
  const { store, reads, renewals, stats } = parkedStore(testStore());
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => { inside.resolve(); await release.promise; return new Response(JSON.stringify({ sample: 'sample 1' }), { status: 200 }); },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await inside.promise;
  // Park the heartbeat: renewals cannot touch the marker while the retry's
  // reads are held, and both reads return the value from before them.
  renewals.arm();
  await waitFor(() => renewals.waiting > 0, 'a parked renewal');
  // The retry already sees the lease as expired when it starts reading.
  clock.now += 400;
  reads.arm();
  const retry = get(headers);
  await waitFor(() => reads.waiting === 1, 'the first delayed read');
  reads.release();
  await waitFor(() => reads.waiting === 1, 'the second delayed read');
  reads.arm(false);
  // Three successful renewals while the retry holds the old marker value.
  for (let i = 1; i <= 3; i += 1) {
    clock.now += 100;
    renewals.release();
    await waitFor(() => stats.renewals === i, `renewal ${i}`);
    await waitFor(() => renewals.waiting > 0, `the next parked renewal ${i}`);
  }
  // The latest marker is still within its lease when the read returns.
  renewals.drain();
  const latest = (await store.get(`mpp:claim:${id}`)) as Record<string, any>;
  clock.now = (latest.at as number) + 100;
  reads.release();
  reads.drain();
  const retryResponse = await retry;
  assert.equal(retryResponse.status, 402);
  assert.equal(deliveries(), 1);
  release.resolve();
  const firstResponse = await first;
  assert.equal(firstResponse.status, 200);
  assert.equal(await firstResponse.text(), JSON.stringify({ sample: 'sample 1' }));
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), JSON.stringify({ sample: 'sample 1' }));
  assert.equal(deliveries(), 1);
});

test('MPP-3: a renewal that lands before the takeover commits defeats it', async () => {
  const clock = { now: 1_000_000 };
  const { store, renewals, takeovers, stats } = parkedStore(testStore());
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => { inside.resolve(); await release.promise; return new Response(JSON.stringify({ sample: 'sample 1' }), { status: 200 }); },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await inside.promise;
  // The lease looks expired to the retry, and the owner renews before the
  // takeover's compare-and-set commits.
  clock.now += 400;
  renewals.arm();
  takeovers.arm();
  const retry = get(headers);
  await waitFor(() => takeovers.waiting > 0, 'the takeover transition');
  await waitFor(() => renewals.waiting > 0, 'the renewal');
  renewals.release();
  await waitFor(() => stats.renewals >= 1, 'the renewal to land');
  renewals.drain();
  takeovers.release();
  takeovers.drain();
  const retryResponse = await retry;
  assert.equal(retryResponse.status, 402);
  assert.equal(stats.takeovers, 0);
  assert.equal(deliveries(), 1);
  release.resolve();
  assert.equal((await first).status, 200);
});

test('MPP-3: concurrent recovery attempts elect exactly one claimant', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, store, deliveries } = setup({
    clock, leaseSeconds: 30,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('worker crashed');
      inside.resolve();
      await release.promise;
      return new Response(JSON.stringify({ sample: 'recovered' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  assert.equal((await get(headers)).status, 502);
  await crash(store, id, clock.now - 31_000);
  const retries = [get(headers), get(headers), get(headers)];
  await inside.promise;
  release.resolve();
  const responses = await Promise.all(retries);
  // Exactly one worker delivers the new content; the others get either
  // in_progress or the owner's recorded outcome - never their own delivery.
  for (const response of responses) {
    assert.ok(response.status === 200 || response.status === 402, `unexpected ${response.status}`);
    if (response.status === 200) assert.equal(await response.text(), JSON.stringify({ sample: 'recovered' }));
  }
  assert.ok(responses.some((response) => response.status === 200));
  assert.equal(deliveries(), 2);
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), JSON.stringify({ sample: 'recovered' }));
  assert.equal(deliveries(), 2);
});

test('MPP-3: a genuinely abandoned claim is recovered after expiry', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const { get, credentialFor, store, deliveries } = setup({
    clock, leaseSeconds: 30,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('worker crashed');
      return new Response(JSON.stringify({ sample: 'recovered' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  const failed = await get(headers);
  assert.equal(failed.status, 502);
  const receipt = failed.headers.get('payment-receipt');
  await crash(store, id, clock.now - 31_000);
  const before = (await store.get(`mpp:claim:${id}`)) as Record<string, any>;
  const late = await get(headers);
  assert.equal(late.status, 200);
  const after = (await store.get(`mpp:claim:${id}`)) as Record<string, any>;
  assert.notEqual(after.token, before.token);
  assert.equal(late.headers.get('payment-receipt'), receipt);
  assert.equal(deliveries(), 2);
});

test('MPP-3: a late previous owner cannot overwrite the new owner', async () => {
  const clock = { now: 1_000_000 };
  const { store, renewals } = parkedStore(testStore());
  const inside = deferred();
  const release = deferred();
  let attempts = 0;
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) {
        inside.resolve();
        await release.promise;
        return new Response(JSON.stringify({ sample: 'late' }), { status: 200 });
      }
      return new Response(JSON.stringify({ sample: 'winner' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await inside.promise;
  // The old owner's heartbeat is stalled, so its lease genuinely expires.
  renewals.arm();
  await waitFor(() => renewals.waiting > 0, 'a parked renewal');
  clock.now += 400;
  const retry = await get(headers);
  assert.equal(retry.status, 200);
  assert.equal(await retry.text(), JSON.stringify({ sample: 'winner' }));
  const winner = (await store.get(`mpp:claim:${id}`)) as Record<string, any>;
  // The old owner's renewal and completion lose to the new owner.
  renewals.release();
  renewals.drain();
  release.resolve();
  const late = await first;
  assert.equal(late.status, 200);
  assert.equal(await late.text(), JSON.stringify({ sample: 'winner' }));
  clock.now += 1_000;
  await new Promise((resolve) => setTimeout(resolve, 250));
  const after = (await store.get(`mpp:claim:${id}`)) as Record<string, any>;
  assert.equal(after.token, winner.token);
  assert.equal(deliveries(), 2);
});

test('MPP-3: completion makes progress while the heartbeat keeps renewing', async () => {
  const clock = { now: 1_000_000 };
  const inner = new MemoryStore();
  const { store, stats } = instrumented(inner);
  const slow = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          // Longer than three heartbeat intervals.
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') await new Promise((resolve) => setTimeout(resolve, 320));
          return (target as any).compareAndSet(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({ clock, leaseSeconds: 0.3, store: slow });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const res = await get(headers);
  assert.equal(res.status, 200);
  assert.equal(stats.completionAttempts, 1, 'the completion landed on its first write');
  assert.equal(stats.completionMisses, 0);
  assert.ok(stats.markerRenewals >= 2, 'the heartbeat renewed during the completion');
  assert.ok(stats.outcomeRenewals > 0, 'the heartbeat extended the unchanged outcome lifetime');
  assert.equal(deliveries(), 1);
});

test('MPP-3: a failed takeover transition starts no second delivery', async () => {
  const clock = { now: 1_000_000 };
  let deliveriesSeen = 0;
  let failNextTakeover = false;
  const inner = testStore();
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (failNextTakeover && String(key).startsWith('mpp:claim:') && prior?.token !== next?.token) {
            failNextTakeover = false;
            throw new Error('store unavailable');
          }
          return target.compareAndSet!(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 30, store,
    deliver: async () => {
      deliveriesSeen += 1;
      if (deliveriesSeen === 1) throw new Error('worker crashed');
      return new Response(JSON.stringify({ sample: 'recovered' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  assert.equal((await get(headers)).status, 502);
  await crash(store, id, clock.now - 31_000);
  failNextTakeover = true;
  const blocked = await get(headers);
  assert.equal(blocked.status, 402);
  assert.equal(deliveries(), 1);
  const late = await get(headers);
  assert.equal(late.status, 200);
  assert.equal(deliveries(), 2);
});

test('MPP-3: a failed renewal stops the heartbeat but not the completion', async () => {
  const clock = { now: 1_000_000 };
  let failNextRenewal = false;
  let failedRenewals = 0;
  const inner = testStore();
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (failNextRenewal && String(key).startsWith('mpp:claim:') && prior?.token === next?.token) {
            failNextRenewal = false;
            failedRenewals += 1;
            throw new Error('store unavailable');
          }
          return target.compareAndSet!(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const inside = deferred();
  const release = deferred();
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => { inside.resolve(); await release.promise; return new Response(JSON.stringify({ sample: 'sample 1' }), { status: 200 }); },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  const first = get(headers);
  await inside.promise;
  failNextRenewal = true;
  await waitFor(() => failedRenewals === 1, 'the failed renewal');
  release.resolve();
  const res = await first;
  assert.equal(res.status, 200);
  // The heartbeat is dead: the marker does not move even as time passes.
  const at = ((await store.get(`mpp:claim:${id}`)) as Record<string, any>).at;
  clock.now += 10_000;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(((await store.get(`mpp:claim:${id}`)) as Record<string, any>).at, at);
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(deliveries(), 1);
});

test('MPP-3: a transient completion failure is retried to a durable record', async () => {
  const clock = { now: 1_000_000 };
  let completionAttempts = 0;
  const inner = testStore();
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'compareAndSet') {
        return async (key: string, prior: Record<string, any>, next: Record<string, any>, ttl?: number) => {
          if (String(key).startsWith('mpp:outcome:') && next?.status === 'delivered') {
            completionAttempts += 1;
            if (completionAttempts <= 2) throw new Error('store unavailable');
          }
          return target.compareAndSet!(key, prior, next, ttl);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const { get, credentialFor, deliveries } = setup({ clock, leaseSeconds: 30, store });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const headers = { authorization: credentialFor(challengeHeader) };
  const res = await get(headers);
  assert.equal(res.status, 200);
  assert.equal(completionAttempts, 3);
  assert.equal(deliveries(), 1);
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(deliveries(), 1);
});

test('MPP-3 H: a pending record without a marker is honored by its outcome lease', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const { get, credentialFor, store, deliveries } = setup({
    clock, leaseSeconds: 30,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('worker crashed');
      return new Response(JSON.stringify({ sample: 'recovered' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  assert.equal((await get(headers)).status, 502);
  await crash(store, id, clock.now);
  // A record written before the marker existed: the outcome's claim time is
  // the only lease evidence.
  await store.delete(`mpp:claim:${id}`);
  assert.equal((await get(headers)).status, 402);
  clock.now += 31_000;
  assert.equal((await get(headers)).status, 200);
  assert.equal(deliveries(), 2);
});

test('MPP-3 H: an accepted receipt whose outcome write was interrupted is rebuilt', async () => {
  const clock = { now: 1_000_000 };
  let attempts = 0;
  const { get, credentialFor, store, deliveries } = setup({
    clock, leaseSeconds: 30,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('worker crashed');
      return new Response(JSON.stringify({ sample: 'recovered' }), { status: 200 });
    },
  });
  const challengeHeader = (await get()).headers.get('www-authenticate')!;
  const id = parseChallenge(challengeHeader).id;
  const headers = { authorization: credentialFor(challengeHeader) };
  const failed = await get(headers);
  assert.equal(failed.status, 502);
  const receipt = failed.headers.get('payment-receipt');
  await store.delete(`mpp:outcome:${id}`);
  await store.delete(`mpp:claim:${id}`);
  const retry = await get(headers);
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get('payment-receipt'), receipt);
  assert.equal(deliveries(), 2);
});

// ── MPP-3 R: a stale failed snapshot never displaces a successor ───────────
// After a failed delivery a retry may read the failure and then be delayed for
// an unbounded time. It must never take a marker a successor acquired - not
// even temporarily - and the successor must keep renewing throughout.

/** Tags concurrent retries and parks the losing retry's read of the failure. */
const stalledRetryStore = (inner: StateStore) => {
  const context = new AsyncLocalStorage<string>();
  const reads = parkedOps();
  const stats = { renewals: 0, foreignMarkerWrites: 0 };
  const store = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'get') {
        return async (key: string) => {
          const value = await target.get(key);
          if (context.getStore() === 'loser' && String(key).startsWith('mpp:outcome:') && (value as any)?.status === 'failed') {
            await reads.hold();
            reads.arm(false);
          }
          return value;
        };
      }
      if (prop === 'compareAndSet') {
        return async (key: string, prior: any, next: any, ttl?: number) => {
          const ok = await (target as any).compareAndSet(key, prior, next, ttl);
          if (ok && String(key).startsWith('mpp:claim:')) {
            if (prior?.token === next?.token) stats.renewals += 1;
            else if (context.getStore() === 'loser') stats.foreignMarkerWrites += 1;
          }
          return ok;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store: store as StateStore, context, reads, stats };
};

test('MPP-3 R: a stale failed snapshot cannot displace a successor lease (HTTP)', async () => {
  const clock = { now: 1_000_000 };
  const { store, context, reads, stats } = stalledRetryStore(testStore());
  const winnerStarted = deferred();
  const winnerRelease = deferred();
  let attempts = 0;
  const { get, credentialFor, deliveries } = setup({
    clock, leaseSeconds: 0.3, store,
    deliver: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('first delivery failed');
      winnerStarted.resolve();
      await winnerRelease.promise;
      return new Response(JSON.stringify({ sample: 'sample 2' }), { status: 200 });
    },
  });
  const headers = { authorization: credentialFor((await get()).headers.get('www-authenticate')!) };
  assert.equal((await get(headers)).status, 502);
  // A retry reads the failure and is parked before it can act on it.
  reads.arm();
  const loser = context.run('loser', () => get(headers));
  await waitFor(() => reads.waiting >= 1, 'the parked failed read');
  // A second retry acquires the claim and starts the only active recovery.
  const winner = context.run('winner', () => get(headers));
  await winnerStarted.promise;
  // The successor renews while the stale retry is still suspended.
  await waitFor(() => stats.renewals >= 2, 'two renewals by the winner');
  // Resume the stale retry across the heartbeat.
  reads.drain();
  const loserResponse = await loser;
  assert.equal(loserResponse.status, 402);
  assert.equal((await loserResponse.json()).error, 'in_progress');
  // It never wrote the successor's marker, and the winner kept renewing.
  assert.equal(stats.foreignMarkerWrites, 0);
  const renewalsAtLoserEnd = stats.renewals;
  await waitFor(() => stats.renewals > renewalsAtLoserEnd, 'a renewal after the loser finished');
  // A later retry is told the payment is in progress, not delivered.
  assert.equal((await get(headers)).status, 402);
  winnerRelease.resolve();
  const winnerResponse = await winner;
  assert.equal(winnerResponse.status, 200);
  assert.equal(await winnerResponse.text(), JSON.stringify({ sample: 'sample 2' }));
  // One accepted payment, one effect: the replay is stable.
  const replay = await get(headers);
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), JSON.stringify({ sample: 'sample 2' }));
  assert.equal(deliveries(), 2);
});

test('MPP-3 R: a stale failed snapshot cannot displace a successor lease (MCP)', async () => {
  const clock = { now: 1_000_000 };
  const { store, context, reads, stats } = stalledRetryStore(testStore());
  const winnerStarted = deferred();
  const winnerRelease = deferred();
  let calls = 0;
  const { callTool, credentialFor } = setup({
    clock, leaseSeconds: 0.3, store,
    mcpDeliver: async () => {
      calls += 1;
      if (calls === 1) throw new Error('tool crashed');
      winnerStarted.resolve();
      await winnerRelease.promise;
      return { sample: 'sample 2' };
    },
  });
  // The challenge id is derived from the call, so unique arguments keep this
  // test off a shared store's keys used by earlier MCP tests.
  const args = { city: `Mentor ${setupCount} ${process.pid}` };
  const challengeHeader = (await (await callTool(args)).json()).error.data.challenge as string;
  const meta = { 'org.paymentauth/credential': credentialFor(challengeHeader) };
  await callTool(args, meta);
  // A retry reads the failure and is parked before it can act on it.
  reads.arm();
  const loser = context.run('loser', () => callTool(args, meta));
  await waitFor(() => reads.waiting >= 1, 'the parked failed read');
  // A second retry acquires the claim and starts the only active recovery.
  const winner = context.run('winner', () => callTool(args, meta));
  await winnerStarted.promise;
  // The successor renews while the stale retry is still suspended.
  await waitFor(() => stats.renewals >= 2, 'two renewals by the winner');
  // Resume the stale retry across the heartbeat.
  reads.drain();
  const loserBody = await (await loser).json();
  assert.equal(loserBody.error?.code, -32603);
  // It never wrote the successor's marker, and the winner kept renewing.
  assert.equal(stats.foreignMarkerWrites, 0);
  const renewalsAtLoserEnd = stats.renewals;
  await waitFor(() => stats.renewals > renewalsAtLoserEnd, 'a renewal after the loser finished');
  // A later retry is told the payment is in progress, not delivered.
  assert.equal((await (await callTool(args, meta)).json()).error?.code, -32603);
  winnerRelease.resolve();
  const winnerBody = await (await winner).json();
  assert.equal(winnerBody.result?.sample, 'sample 2');
  // One accepted payment, one effect: the replay is stable.
  const replay = await (await callTool(args, meta)).json();
  assert.equal(replay.result?.sample, 'sample 2');
  assert.equal(calls, 2);
});

test('MPP gives each shopper a separate challenge even in one clock tick', async () => {
  const { get } = setup({ clock: { now: 1000 } });
  const challenge = async () => parseChallenge((await get()).headers.get('www-authenticate')!);
  const a = await challenge(), b = await challenge();
  assert.notEqual(a.id, b.id);
});

test('MPP authenticates the selected field and rejects ambiguous proof shapes', async () => {
  const { mpp, sandbox } = setup();
  const request = { item: 'tea' };
  const c = mpp.issue(request, { header: 'Payment-Authorization' });
  const value = { challenge: serializeChallenge(c), payload: sandbox.issue(c.id) };
  const changed = { ...c, header: undefined };
  await assert.rejects(mpp.verify(encodeCredential({ ...value, challenge: serializeChallenge(changed) }), { request }), MppError);
  assert.throws(() => parseChallenge(value.challenge + ', ID="duplicate"'), MppError);
  assert.throws(() => parseChallenge(value.challenge.replace('realm=', 'unparsed realm=')), MppError);
  assert.throws(() => serializeChallenge({ ...c, description: 'invalid\r\nline' }), MppError);
  const raw = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  assert.throws(() => decodeCredential(raw({ ...value, payload: [] })), MppError);
  const fromObject = decodeCredential(raw({ ...value, challenge: c }));
  assert.equal(fromObject.challenge, value.challenge);
  await mpp.verify(encodeCredential(fromObject), { request });
});

test('MPP binds a signed-in resource and its cached delivery to the same account', async () => {
  const store = testStore();
  const method = new SandboxMppMethod('fixture');
  const mpp = new Mpp({ store, realm: 'pay.example', challengeKey: 'key', methods: [method], defaultMethod: 'sandbox' });
  const g = createAgentGateway({ site: { name: 'Pay Co', url: 'https://pay.example' }, state: store,
    auth: { keys: [{key:'key-a'}, {key:'key-b'}] } });
  let deliveries = 0;
  mountMpp(g, { mpp, store, path: '/private', price: money(5, USD),
    deliver: () => { deliveries++; return new Response('report'); } });
  const get = (authorization: string, token?: string) => g.handle(new Request('https://pay.example/private', {
    headers: { authorization, ...(token ? { 'Payment-Authorization': token } : {}) },
  }));
  const header = (await get('bearer key-a')).headers.get('www-authenticate')!;
  const challenge = parseChallenge(header);
  assert.equal(challenge.header, 'Payment-Authorization');
  assert.doesNotMatch(Buffer.from(challenge.request, 'base64url').toString(), /key-a/);
  const token = encodeCredential({ challenge: header, payload: method.issue(challenge.id) });
  assert.equal((await get('Bearer key-b',token)).status, 402);
  assert.equal((await get('Bearer key-a',token)).status, 200);
  assert.equal((await get('Bearer key-b',token)).status, 402);
  assert.equal(deliveries, 1);
});

test('MPP identifies a parked payment even if the clock moved', async () => {
  const { get, clock, credentialFor } = setup({ deliver: () => { throw new Error('fixture'); }, onDeliveryFailure: () => 'refund-review' });
  const auth = { authorization: credentialFor((await get()).headers.get('www-authenticate')!) };
  assert.equal((await get(auth)).status, 502);
  clock.now += 1000;
  const retry = await get(auth);
  assert.match((await retry.json()).detail, /refund review/i);
});

test('MPP keeps a used credential closed when its evidence has expired', async () => {
  const { get, credentialFor, store } = setup();
  const header = (await get()).headers.get('www-authenticate')!;
  const auth = {authorization: credentialFor(header)};
  assert.equal((await get(auth)).status, 200);
  await store.delete('mpp:payload:' + parseChallenge(header).id);
  const c = decodeCredential(auth.authorization);
  const retry = await get({authorization: encodeCredential({...c,payload:{wrong:true}})});
  assert.equal(retry.status, 402);
  assert.equal(retry.headers.get('payment-receipt'), null);
});

test('decoded delivery and its replay omit upstream framing and connection headers', async () => {
  const { get, credentialFor, deliveries } = setup({
    deliver: () => new Response('Whole document', { headers: {
      'Content-Type':'text/plain', 'Content-Encoding':'gzip', 'Content-Length':'4',
      'Transfer-Encoding':'chunked', Connection:'keep-alive, X-Local', 'X-Local':'internal',
      'Set-Cookie':'foo=test', 'X-Document':'retained',
    }}),
  });
  const authorization = credentialFor((await get()).headers.get('www-authenticate')!);
  for (let i = 0; i < 2; i++) {
    const response = await get({ authorization });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'Whole document');
    for (const name of ['content-length','transfer-encoding','content-encoding','connection','x-local','set-cookie']) {
      assert.equal(response.headers.get(name), null, name);
    }
    assert.equal(response.headers.get('x-document'), 'retained');
  }
  assert.equal(deliveries(), 1);
});
