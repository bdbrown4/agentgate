import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';

// The server card is built per caller, so it must be uncacheable by shared
// caches and keyed on every identity header. The generic catalog is not
// per-caller and must stay distinguishable from the card.

const ADMIN_KEY = 'admin-key-123';
const ORIGIN = 'https://app.example';

const gateway = () => createAgentGateway({
  site: { name: 'Card Cache Inc', url: 'https://card.example' },
  cors: { origins: [ORIGIN] },
  auth: { keys: [{ key: ADMIN_KEY, name: 'ben', scopes: ['admin'] }] },
  mcp: {
    tools: [
      {
        name: 'public_tool',
        public: true,
        inputSchema: { type: 'object' },
        handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
      },
      {
        name: 'admin_tool',
        inputSchema: { type: 'object' },
        scopes: ['admin'],
        handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
      },
    ],
  },
});

const card = (headers: Record<string, string> = {}) =>
  gateway().handle(new Request('http://localhost/.well-known/mcp-server-card.json', { headers: { origin: ORIGIN, ...headers } }));

const catalog = (headers: Record<string, string> = {}) =>
  gateway().handle(new Request('http://localhost/.well-known/ai-catalog.json', { headers: { origin: ORIGIN, ...headers } }));

const assertPrivate = (res: Response, label: string) => {
  assert.equal(res.headers.get('cache-control'), 'private, no-store', `${label}: not storable by a shared cache`);
  const vary = (res.headers.get('vary') ?? '').toLowerCase();
  assert.match(vary, /authorization/, `${label}: Vary carries Authorization`);
  assert.match(vary, /x-api-key/, `${label}: Vary carries X-API-Key`);
  assert.match(vary, /origin/, `${label}: existing Vary: Origin is merged, not replaced`);
};

test('the anonymous card is private, no-store and varies on identity headers', async () => {
  const res = await card();
  assert.equal(res.status, 200);
  assertPrivate(res, 'anonymous');
});

test('the authorized card is private, no-store and varies on identity headers', async () => {
  const res = await card({ authorization: `Bearer ${ADMIN_KEY}` });
  assert.equal(res.status, 200);
  assertPrivate(res, 'authorized');
});

test('a rejected card request is private, no-store and varies on identity headers', async () => {
  const res = await card({ 'x-api-key': 'wrong-key' });
  assert.equal(res.status, 401);
  assertPrivate(res, 'rejected');
});

test('the card is per caller: a key sees tools an anonymous caller cannot', async () => {
  const anon = await (await card()).json() as { tools: { name: string }[] };
  const keyed = await (await card({ authorization: `Bearer ${ADMIN_KEY}` })).json() as { tools: { name: string }[] };
  assert.ok(!anon.tools.some((t) => t.name === 'admin_tool'), 'anonymous card hides the admin tool');
  assert.ok(keyed.tools.some((t) => t.name === 'admin_tool'), 'keyed card shows the admin tool');
  assert.ok(!JSON.stringify(keyed).includes(ADMIN_KEY), 'the card never echoes the key');
});

test('the generic catalog stays cacheable and identical for every caller', async () => {
  const anon = await catalog();
  const keyed = await catalog({ authorization: `Bearer ${ADMIN_KEY}` });
  assert.equal(anon.status, 200);
  assert.equal(keyed.status, 200);
  assert.equal(await anon.text(), await keyed.text(), 'the catalog is not personalized');
  for (const res of [anon, keyed]) {
    assert.equal(res.headers.get('cache-control'), null, 'no private directive on the generic catalog');
    assert.doesNotMatch((res.headers.get('vary') ?? '').toLowerCase(), /authorization|x-api-key/);
  }
});

test('the standard connection card is public and identical for every caller', async () => {
  const fetchCard = (headers: Record<string, string> = {}) =>
    gateway().handle(new Request('http://localhost/mcp/server-card', { headers }));
  const anon = await fetchCard();
  const keyed = await fetchCard({ authorization: `Bearer ${ADMIN_KEY}` });
  const rejected = await fetchCard({ 'x-api-key': 'wrong-key' });
  assert.equal(anon.status, 200);
  assert.equal(keyed.status, 200);
  assert.equal(rejected.status, 200, 'a connection card has no caller-specific view to reject');
  assert.equal(await anon.text(), await keyed.text(), 'the connection card is not personalized');
  assert.equal(anon.headers.get('cache-control'), 'public, max-age=300', 'a shared cache may store it');
  assert.doesNotMatch((anon.headers.get('vary') ?? '').toLowerCase(), /authorization|x-api-key/, 'nothing identity-dependent varies');
  assert.doesNotMatch(await (await fetchCard({ authorization: `Bearer ${ADMIN_KEY}` })).text(), /admin_tool/);
});

test('the public slash alias never includes scoped tools or interprets identity headers', async () => {
  const gw = gateway();
  const expected = await (await gw.handle(new Request('https://card.example/mcp/server-card'))).text();
  for (const token of [ADMIN_KEY, 'unrecognized']) {
    const res = await gw.handle(new Request('https://card.example/.well-known/mcp/server-card.json', {
      headers: { authorization: 'Bearer ' + token, origin: ORIGIN },
    }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
    assert.doesNotMatch(res.headers.get('vary') ?? '', /authorization|x-api-key/i);
    assert.equal(await res.text(), expected);
  }
});
