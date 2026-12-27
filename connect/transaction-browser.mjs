// Non-payment example. Run the installed MCP, WebMCP and A2A adapters
// against an isolated delivery service. All requests stay in this process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve(process.env.AGENTGATE_TEST_INSTALL ?? 'connect/artifacts/installed', 'test.cjs'));
const { createAgentGateway, hashArguments, MemoryStore } = require('@bdbrown4/agentgate');
const { TransactionJournal, TransactionError } = require('@bdbrown4/agentgate/transactions');
const { runTransactionContract } = require('@bdbrown4/agentgate/testing');
const { chromium } = createRequire(new URL('../site/package.json', import.meta.url))('playwright');
const origin = 'https://dispatch.example';
const grants = new Map();
const provider = new Map();
const store = new MemoryStore();
const trace = new Set();
let gateway, order, scenario, deliveries = 0;

function worker() {
  const journal = new TransactionJournal(store);
  async function deliver(input, route) {
    trace.add(route);
    // The fixture mints and consumes a new scoped grant on every invocation.
    const grant = grants.get(input.grant);
    grants.delete(input.grant);
    const intent = {
      merchant:'demo', effect:'fulfill', subject:'buyer', purchaseId:order,
      termsHash:hashArguments({quantity:input.quantity, destination:'locker-4'}),
    };
    const permit = () => grant?.order === order && grant.route === route && grant.lookup === input.lookup;
    try {
      const row = input.lookup ? await journal.recover(intent, permit, ({key}) => {
        const reference = provider.get(key);
        return reference ? {status:'succeeded', reference} : {status:'unknown'};
      }) : await journal.execute(intent, route, permit, async ({key}) => {
        // Count attempts independently of provider deduplication.
        deliveries++;
        provider.set(key, 'parcel-' + order);
        await new Promise(resolve => setTimeout(resolve, 25));
        if (scenario === 'recovery') throw Error('lost receipt');
        return {status:'succeeded', reference:provider.get(key)};
      });
      return {status:row.status,reference:row.reference};
    } catch (error) {
      if (error instanceof TransactionError) return {status:error.code};
      throw error;
    }
  }

  return createAgentGateway({
    site:{name:'Delivery fixture',url:origin}, state:store, rateLimit:false,
    webMcp:{result:'structured',credentials:'omit'},
    mcp:{tools:[{
      name:'deliver',public:true,description:'Deliver one fixture order.',
      inputSchema:{type:'object',properties:{grant:{type:'string'},quantity:{type:'number'},lookup:{type:'boolean'}},
        required:['grant','quantity','lookup']},
      async handler(input) {
        // Route labels are test instrumentation. Only the host issues a grant.
        const route = grants.get(input.grant)?.route === 'webmcp' ? 'webmcp' : 'mcp';
        const result = await deliver(input, route);
        return {content:[{type:'text',text:result.status}],structuredContent:result};
      },
    }]},
    a2a:{public:true,skills:[{id:'fulfill',name:'Fulfill',description:'Deliver a fixture order.'}],
      async onMessage(message) {
        const data = await deliver(message.parts[0].data, 'a2a');
        return {kind:'message',role:'agent',messageId:randomUUID(),parts:[{kind:'data',data}]};
      },
    },
  });
}

const chrome = process.platform === 'win32' || process.env.AGENTGATE_DOCS_CHROME === '1';
const browser = await chromium.launch({ channel:chrome ? 'chrome' : undefined });
try {
  gateway = worker();
  const page = await browser.newPage({ serviceWorkers:'block' });
  page.setDefaultTimeout(10000);
  let browserCalls = 0;
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<script src="/webmcp.js"></script>'});
    if (!['/webmcp.js','/mcp'].includes(url.pathname)) return route.abort();
    if (url.pathname === '/mcp') browserCalls++;
    const response = await gateway.handle(new Request(url, {
      method:request.method(), headers:request.headers(), body:request.postData(),
    }));
    return route.fulfill({status:response.status,contentType:response.headers.get('content-type'),body:await response.text()});
  });
  // A registration double captures the real installed WebMCP script.
  await page.addInitScript(() => Object.defineProperty(window,'toolManager',{value:{
    registerTool(tool) { if (tool.name === 'deliver') window.delivery = tool; },
  }}));
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.delivery?.execute === 'function');

  async function invoke(route, step) {
    const input = {grant:randomUUID(),quantity:step === 'altered' ? 1 : 2,lookup:step === 'recover'};
    if (step !== 'denied') grants.set(input.grant, {order,route,lookup:input.lookup});
    if (route === 'webmcp') {
      const prior = browserCalls;
      const result = await page.evaluate(input => window.delivery.execute(input), input);
      assert.equal(browserCalls, prior + 1);
      return result;
    }
    const mcp = route === 'mcp';
    const id = randomUUID();
    const params = mcp ? {name:'deliver',arguments:input} : {
      message:{messageId:id,role:'ROLE_USER',parts:[{data:input}]},
      configuration:{acceptedOutputModes:['application/json']},
    };
    const response = await gateway.handle(new Request(origin + '/' + route, {
      method:'POST', headers:{'content-type':'application/json',accept:'application/json, text/event-stream','A2A-Version':'1.0'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:mcp?'tools/call':'SendMessage',params}),
    }));
    const data = await response.json();
    assert.equal(response.status,200);
    assert.equal(data.id,id);
    assert.ok(!data.error);
    return mcp ? data.result.structuredContent : data.result.message.parts[0].data;
  }
  const routes = ['webmcp','mcp','a2a'];
  for (const mode of ['race','recovery','recovery','recovery']) {
    order = randomUUID();
    scenario = mode;
    trace.clear();
    const before = {deliveries,parcels:provider.size};
    const after = {deliveries:deliveries+1,parcels:provider.size+1};
    const passed = await runTransactionContract({
      scenario,routes,before,after,uncertain:after,reference:'parcel-' + order, invoke,
      observe:() => ({deliveries,parcels:provider.size}),
      restart:() => { gateway = worker(); },
    });
    assert.deepEqual(passed,routes);
    assert.deepEqual(trace,new Set(routes));
    assert.equal(grants.size,0);
    console.log('PASS', scenario, routes.join(' -> '), 'one delivery');
    routes.push(routes.shift());
  }
  assert.equal(deliveries,4);
  assert.equal(provider.size,4);
} finally {
  await browser.close();
  store.dispose();
}
