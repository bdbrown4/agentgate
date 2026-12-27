// A disposable, single-buyer merchant with one approved purchase and four
// distinct wire identities. Each route still runs its own validation first.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { hashArguments } from '../src/approval.ts';
import { createAgentGateway } from '../src/gateway.ts';
import { MemoryStore } from '../src/state.ts';
import { OperationJournal } from '../src/operations.ts';
import { TransactionJournal } from '../src/transactions.ts';
import { PaymentsEngine } from '../src/payments/engine.ts';
import { mountAcp, sandboxAcpMerchant, ACP_SNAPSHOT } from '../src/payments/acp.ts';
import { money, moneyFormat } from '../src/payments/money.ts';
import { SandboxMethod } from '../src/payments/sandbox.ts';
import { mountPayments, catalogPrice } from '../src/payments/surface.ts';
import type { PaymentMethod } from '../src/payments/contracts.ts';
import { createUcpGateway } from '../src/ucp/index.ts';
import { profile } from '../src/ucp/profiles.ts';

const origin = 'https://shop.example';
const platform = 'https://platform.example/.well-known/ucp';
const unit = money(1000, moneyFormat('USD', 2));
const price = money(2000, unit.format);
const wallet = {id:'wallet', version:'2026-08-25', spec:'https://pay.example/spec', schema:'https://pay.example/schema'};
const totals = [{type:'subtotal', amount:2000}, {type:'total', amount:2000}];
const checkout = {
  id:'checkout_1', currency:'USD', status:'ready_for_complete', totals,
  line_items:[{id:'line', quantity:2, item:{id:'loaf', title:'Loaf', price:1000}, totals}],
  links:[{type:'terms_of_service', url:origin + '/terms'}],
};
const payment = {instruments:[{id:'card1',handler_id:wallet.id,type:'card',credential:{type:'token',token:'fixture'}}]};
const routes = ['http','mcp','acp','ucp'] as const;

// Protocol keys, order numbers and credentials never serve as cross-protocol authorization.
for (const first of routes) test('one verified capture and one fulfillment starting at ' + first, async t => {
  const store = new MemoryStore();
  t.after(() => store.dispose());
  const provider = new SandboxMethod();
  const approved = {
    subject:'buyer', merchant:'bakery', purchaseId:randomUUID(),
    termsHash:hashArguments({item:'loaf', quantity:2, total:price, pickup:'2027-01-08', revision:'7'}),
  };
  const journal = new TransactionJournal(store);
  let orders = 0;
  async function order(route: string) {
    const paid = await journal.inspect({...approved, effect:'capture'}, () => true);
    const result = await journal.execute({...approved, effect:'fulfill'}, route,
      () => paid.status === 'succeeded' && paid.reference === 'sbx_1',
      () => ({status:'succeeded', reference:'order-' + ++orders}));
    assert.equal(result.status, 'succeeded');
    return {id:result.reference, permalink_url:origin + '/orders/' + result.reference};
  }
  async function charge(route: string, amount: typeof price, merchant: string) {
    // Here the test fixture only mounts one SKU and accepts one authenticated
    // buyer. Multi-purchase hosts resolve the complete order from trusted state.
    const result = await journal.execute({...approved, effect:'capture'}, route,
      () => merchant === approved.merchant && amount.minor === 2000 && amount.format.code === 'USD' &&
        amount.format.decimals === 2 && !amount.format.network,
      async ({key}) => {
        const res = await provider.dispatch({operationId:key, idempotencyKey:key, amount, payee:merchant, handlerId:provider.handlerId});
        if (res.ok) return {status:'succeeded',reference:res.providerReference};
        return {status:res.definitive ? 'failed' : 'unknown'};
      });
    assert.equal(result.status,'succeeded');
    return result.reference;
  }
  const peer = profile(['checkout']);
  peer.ucp.payment_handlers = {'example.pay': [{...wallet, id:'peer'}]};
  const saved = new Map<string, Promise<Record<string, unknown>>>();
  const ucp = createUcpGateway({
    site:origin, platforms:{[platform]:peer}, paymentHandlers:{'example.pay':[wallet]},
    commerce:{
      authorize: ctx => ctx.request.headers.get('authorization') === 'Bearer buyer' &&
        ctx.id === checkout.id && ctx.operation === 'complete_checkout' ? approved.subject : null,
      executeOnce(info, run) {
        // Each wire call below uses a fresh key for a single approved checkout.
        if (!saved.has(info.fingerprint)) saved.set(info.fingerprint, run());
        return saved.get(info.fingerprint)!;
      },
      approveCompletion: (ctx, current) => ctx.principal === approved.subject &&
        hashArguments(current) === hashArguments(checkout) && hashArguments(ctx.body.payment) === hashArguments(payment),
      checkout:{
        create: () => assert.fail(), update: () => assert.fail(), cancel: () => assert.fail(),
        get: () => checkout,
        async complete(ctx) {
          assert.deepEqual(ctx.approvedCheckout, checkout);
          assert.equal(await charge('ucp', price, approved.merchant), 'sbx_1');
          return {...checkout, status:'completed', order:await order('ucp')};
        },
      },
    },
  });

  async function call(route: typeof routes[number]) {
    const headers = {authorization:'Bearer buyer','content-type':'application/json',accept:'application/json, text/event-stream',
      'idempotency-key':randomUUID(), 'request-id':randomUUID(), 'ucp-agent':'profile="' + platform + '"', 'api-version':ACP_SNAPSHOT};
    if (route === 'ucp') {
      const path = origin + '/ucp/checkout-sessions/' + checkout.id + '/complete';
      const response = await ucp.handle(new Request(path,{method:'POST',headers,body:JSON.stringify({payment})}));
      const body = await response.json();
      assert.equal(response.status,200,JSON.stringify(body));
      assert.equal(body.order.id,'order-1');
      return;
    }
    const method: PaymentMethod = {
      capabilities: () => provider.capabilities(), handlerId:provider.handlerId, idempotent:true,
      async dispatch(input) {
        const providerReference = await charge(route, input.amount, input.payee);
        return {ok:true,providerReference,status:'captured'};
      },
      status:async () => ({state:'unknown'}),
    };
    const gateway = createAgentGateway({site:{name:'Store',url:origin},state:store, rateLimit:false,
      auth:{required:true,verify:key => key === 'buyer'
        ? {id:'buyer',name:'buyer',scopes:['payments:pay','payments:read'],anonymous:false} : undefined},
      mcp:{tools:[]}});
    const engine = new PaymentsEngine({store,journal:new OperationJournal({store}),host:{methods:[method]}});
    const post = async (path: string, payload: unknown) => {
      const response = await gateway.handle(new Request(origin + path,{method:'POST',headers:{
        ...headers,'idempotency-key':randomUUID(),
      },body:JSON.stringify(payload)}));
      const body = await response.json();
      assert.ok([200,201].includes(response.status),JSON.stringify(body));
      return body;
    };
    if (route === 'acp') {
      const merchant = sandboxAcpMerchant({name:'bakery', catalog:{loaf:{name:'Loaf',price:unit}},tokenSecret:'fixture-only'});
      merchant.createOrder = async ({session}) => ({
        ...await order(route), checkout_session_id:session.id, status:'confirmed', totals:session.totals,
        line_items:session.line_items.map(line => ({
          id:line.id, title:'Loaf', quantity:{ordered:line.quantity,current:line.quantity},
        })),
      });
      mountAcp(gateway,{engine,merchant,store,method:()=>'sandbox'});
      const session = await post('/checkout_sessions',{line_items:[{id:'loaf',quantity:2}],currency:'USD',capabilities:{}});
      const done = await post('/checkout_sessions/' + session.id + '/complete',
        {payment_data:{handler_id:'sandbox_token',token:merchant.issueToken('buyer', session.id)}});
      assert.equal(done.order.id,'order-1');
      return;
    }
    mountPayments(gateway,{engine,merchant:'bakery',price:catalogPrice({loaf:unit},'7')});
    const args = {item:'loaf',quantity:2,idempotencyKey:randomUUID()};
    const receipt = route === 'http' ? (await post('/payments/pay',args)).receipt :
      (await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'payments__pay',arguments:args}})).result._meta['org.paymentauth/receipt'];
    assert.equal(receipt.status,'captured');
    assert.equal((await order(route)).id,'order-1');
  }
  await call(first);
  for (const route of routes) await call(route);
  assert.equal((await journal.inspect({...approved,effect:'capture'}, () => true)).route,first);
  assert.equal(provider.dispatches.length,1);
  assert.equal(provider.captures,1);
  assert.equal(orders,1);
});
