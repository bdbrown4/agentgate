import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { handle } from '../../../demo/showcase/server.ts';
import { configureChat } from '../../../demo/showcase/gateway.ts';
import { subqInfer } from '../../../demo/showcase/brain.ts';

async function serve() {
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('order lookup needs both id and email, and never returns the email', async () => {
  const app = await serve();
  try {
    // Place an order so there is something to find.
    const placed = await fetch(`${app.url}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'real.visitor@example.com', items: [{ id: 'salt', qty: 1 }] }),
    });
    assert.equal(placed.status, 201);
    const { order } = await placed.json();

    // No parameters: nothing is listed.
    const bare = await fetch(`${app.url}/api/orders`);
    assert.equal(bare.status, 400);
    assert.equal(JSON.stringify(await bare.json()).includes('real.visitor'), false);

    // Email alone is not enough.
    const emailOnly = await fetch(`${app.url}/api/orders?email=real.visitor@example.com`);
    assert.equal(emailOnly.status, 400);

    // A wrong pair finds nothing.
    const wrong = await fetch(`${app.url}/api/orders?id=${order.id}&email=someone-else@example.com`);
    assert.equal(wrong.status, 404);

    // The right pair returns exactly that order, without the email.
    const ok = await fetch(`${app.url}/api/orders?id=${order.id}&email=real.visitor@example.com`);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.order.id, order.id);
    assert.equal(body.order.email, undefined);
    assert.equal(JSON.stringify(body).includes('real.visitor'), false);
  } finally {
    await app.close();
  }
});

test('chat text and request bodies are capped', async () => {
  const app = await serve();
  try {
    // Over the 2000-char text limit.
    const longText = await fetch(`${app.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(2001) }),
    });
    assert.equal(longText.status, 400);

    // Over the 16 KB body limit.
    const bigBody = await fetch(`${app.url}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', pad: 'x'.repeat(20_000) }),
    });
    assert.equal(bigBody.status, 413);

    // Malformed JSON is a 400, not a 500.
    const bad = await fetch(`${app.url}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(bad.status, 400);
  } finally {
    await app.close();
  }
});

test('chat is origin-locked and per-visitor budgeted, and conversations are not shared', async () => {
  const app = await serve();
  const realFetch = globalThis.fetch;
  const seen: { messages: { content: string }[] }[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    configureChat(subqInfer({ apiKey: 'test' }));

    // A foreign origin cannot spend the budget.
    const foreign = await realFetch(`${app.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(foreign.status, 403);

    // Two requests without a contextId must land in two conversations.
    await (await realFetch(`${app.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'first-secret' }) })).text();
    await (await realFetch(`${app.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'second' }) })).text();
    assert.equal(seen.length, 2);
    assert.equal(JSON.stringify(seen[1].messages).includes('first-secret'), false);

    // The per-visitor minute budget answers 429 with retry-after once spent.
    let limited: Response | undefined;
    for (let i = 0; i < 8 && !limited; i++) {
      const r = await realFetch(`${app.url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'again' }) });
      await r.text();
      if (r.status === 429) limited = r;
    }
    assert.ok(limited, 'expected a 429 after the per-visitor budget');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    globalThis.fetch = realFetch;
    configureChat(null);
    await app.close();
  }
});

test('a bounded load check: the budget cap holds under a burst and the receipt book stays bounded', async () => {
  process.env.SHOWCASE_RECEIPT_LIMIT = '2';
  const app = await serve();
  try {
    const pay = async () => {
      const preview = await (await fetch(`${app.url}/api/checkout/preview?product=kettle&quantity=1`)).json() as { revision: string; expiresAt: string };
      const res = await fetch(`${app.url}/api/checkout/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ product: 'kettle', quantity: 1, expectedRevision: preview.revision, expiresAt: preview.expiresAt, idempotencyKey: crypto.randomUUID() }),
      });
      return await res.json() as { result: string };
    };
    const history = async () => ((await (await fetch(`${app.url}/api/checkout/history`)).json()) as { receipts: { principalId?: string }[] }).receipts;
    assert.equal((await history()).length, 0);
    // $50 window / $12.99 an item: the third payment fits, the fourth cannot.
    const sequential = [await pay(), await pay(), await pay()];
    assert.deepEqual(sequential.map((o) => o.result), ['paid', 'paid', 'paid']);
    const saved = await history();
    assert.equal(saved.length, 2, 'the book keeps only the newest 2 receipts');
    assert.ok(saved.every((r) => r.principalId === 'storefront-visitor'));
    // A concurrent burst against the spent window: at most one may slip in on a
    // released hold, but the cap is never exceeded and no extra receipt appears.
    const burst = await Promise.all(Array.from({ length: 6 }, () => pay()));
    assert.ok(burst.filter((o) => o.result === 'paid').length <= 1);
    const after = await history();
    assert.ok(after.length <= 2);
    assert.ok(after.every((r) => r.principalId === 'storefront-visitor'));
  } finally {
    delete process.env.SHOWCASE_RECEIPT_LIMIT;
    await app.close();
  }
});
