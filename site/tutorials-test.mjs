// These guides use the package entry points built by npm run pages:build.
// Run the actual examples with synthetic identities and in-memory state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { MemoryStore, OperationJournal } from '@bdbrown4/agentgate';

async function example(page, declaration) {
  const markdown = readFileSync(new URL('../docs/' + page + '.md', import.meta.url), 'utf8');
  const blocks = [...markdown.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm)]
    .map(match => match[1])
    .filter(block => block.includes(declaration));
  assert.equal(blocks.length, 1, page + ' must contain one example of ' + declaration);
  const js = ts.transpileModule(blocks[0], {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const source = js.replace(/from ['"](@bdbrown4\/agentgate[^'"]*)['"]/g,
    (_, entry) => 'from ' + JSON.stringify(import.meta.resolve(entry)));
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

const principal = {
  id: 'sales-rep', name: 'Sales Rep', tenant: 'store', anonymous: false, scopes: ['quotes:send'],
};

test('approving a draft authorizes a retry of that revision and sends nothing on its own', async () => {
  const { quoteGateway } = await example('approver-integration', 'function quoteGateway');
  let sends = 0;
  const key = crypto.randomUUID();
  const gateway = quoteGateway(
    token => token === key ? principal : undefined,
    // Only this in-process fixture uses a synthetic session.
    async request => {
      const id = request.headers.get('x-test-session');
      if (id) return { id, tenant: principal.tenant, canApproveQuotes: true };
    },
    () => {
      sends++;
      return { content: [{ type: 'text', text: 'Sent' }] };
    },
  );

  async function send(revision) {
    const response = await gateway.handle(new Request('https://sales.example/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'send_quote', arguments: { quoteId: 'q1', revision } },
      }),
    }));
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }

  const notice = (await send(1)).structuredContent.approval;
  assert.equal(notice.status, 'pending');
  assert.equal((await send(1)).structuredContent.approval.id, notice.id);
  const page = headers => gateway.handle(new Request(notice.url, { headers }));
  assert.equal((await page({})).status, 401);
  assert.equal((await page({ 'x-test-session': principal.id })).status, 403);
  const headers = { 'x-test-session': 'reviewer' };
  const form = await page(headers);
  assert.equal(form.status, 200);
  const csrf = (await form.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const decision = await gateway.handle(new Request(notice.url, {
    method: 'POST', headers, body: new URLSearchParams({ decision: 'approve', csrf }),
  }));
  assert.equal(decision.status, 200);
  assert.notEqual((await send(2)).structuredContent.approval.id, notice.id);
  assert.equal(sends, 0);
  assert.equal((await send(1)).content[0].text, 'Sent');
  assert.equal((await send(1)).structuredContent.approval.status, 'pending');
  assert.equal(sends, 1);
});

test('the operation example never redispatches a succeeded or uncertain shipment', async () => {
  const { shipOrder } = await example('operations', 'function shipOrder');
  const journal = new OperationJournal({ store: new MemoryStore() });
  const attempts = [];
  async function ship(orderId, key) {
    attempts.push(key);
    if (orderId === 'no-reply') throw new Error('Ambiguous result');
    if (orderId === 'sold-out') return { status: 'rejected' };
    return { status: 'shipped', reference: 'shipment-1' };
  }
  for (const [id, status] of [['order', 'succeeded'], ['no-reply', 'unknown'], ['sold-out', 'failed']]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await shipOrder(journal, principal, id, 'ship-' + id, ship);
      assert.equal(result.status, status);
    }
  }
  assert.deepEqual(attempts, ['ship-order', 'ship-no-reply', 'ship-sold-out']);
});

test('the price example can quote a widget but has no authority to pay', async () => {
  const { quoteShop } = await example('payments', 'function quoteShop');
  const key = crypto.randomUUID();
  const { gateway, sandbox, receipts } = quoteShop(key);
  const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  const quote = await gateway.handle(new Request('https://shop.example/payments/quote?item=widget', { headers }));
  assert.equal(quote.status, 200);
  assert.deepEqual((await quote.json()).total, { minor: 1299, format: { code: 'USD', decimals: 2 } });
  const pay = await gateway.handle(new Request('https://shop.example/payments/pay', {
    method: 'POST', headers, body: JSON.stringify({ item: 'widget', quantity: 1, idempotencyKey: 'test' }),
  }));
  assert.equal(pay.status, 403);
  assert.equal(sandbox.dispatches.length, 0);
  assert.equal(receipts.size, 0);
});

test('HTTP and MCP both require a credential for the sandbox forecast', async () => {
  const { gateway } = await example('payments', 'mountMpp(gateway');
  const origin = 'https://weather.example';
  const response = await gateway.handle(new Request(origin + '/paid/forecast'));
  assert.equal(response.status, 402);
  assert.match(response.headers.get('www-authenticate'), /^Payment /);

  const call = await gateway.handle(new Request(origin + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'forecast', arguments: {} },
    }),
  }));
  const { error } = await call.json();
  assert.equal(error.code, -32042);
  assert.equal(error.data.method, 'sandbox');
  assert.ok(error.data.challenge);
});
