// Private conformance fixture. The two test callbacks /browser and /state are
// never registered on an SDK gateway. Only this process listens for them.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const require = createRequire(resolve(process.env.AGENTGATE_TEST_INSTALL ?? 'connect/artifacts/installed', 'test.cjs'));
const { createAgentGateway } = require('@bdbrown4/agentgate');
const { chromium } = createRequire(new URL('../site/package.json', import.meta.url))('playwright');

const server = createServer((req, res) => {
  handle(req, res).catch(e => {
    errors.push(e.message);
    res.writeHead(500).end();
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const origin = 'http://127.0.0.1:' + port;
const errors = [];
const ids = new Set();
let mode, state, trace, before, browserCall, page;

function quote(input) {
  assert.deepEqual(input, {items:[{quantity:2, sliced:true}]});
  if (input.items[0].quantity > state.inventory) return {error:'insufficient stock'};
  return {quote:{totalCents:1000 * input.items[0].quantity, currency:'USD', sliced:input.items[0].sliced}};
}
const gateway = createAgentGateway({
  site: {name:'Isolated bakery', url:origin}, rateLimit:false,
  mcp: { tools:[{
    name:'quote_cart', public:true, description:'Price the fixture basket.',
    inputSchema:{type:'object', required:['items'], properties:{items:{type:'array', items:{type:'object'}}}},
    annotations:{readOnlyHint:true},
    handler(input) {
      const value = quote(input);
      if (value.error) return {isError:true, content:[{type:'text', text:value.error}]};
      return {content:[{type:'text', text:'$20'}], structuredContent:value};
    },
  }]},
  webMcp: {result:'structured', credentials:'omit'},
  a2a: {public:true, skills:[{id:'quote', name:'Quote', description:'Estimate a basket.'}],
    onMessage(message) {
      return {kind:'message', role:'agent', messageId:randomUUID(),
        parts:[{kind:'data', data:quote(message.parts[0].data)}]};
    },
  },
});

async function handle(req, res) {
  if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
    return res.writeHead(403).end();
  }
  if (req.method === 'GET') {
    if (req.url === '/') return res.writeHead(200, {'Content-Type':'text/html'}).end('<script src="/webmcp.js"></script>');
    if (req.url !== '/webmcp.js') return res.writeHead(404).end();
    const script = await gateway.handle(new Request(origin + req.url));
    return res.writeHead(200, {'Content-Type':'text/javascript'}).end(await script.text());
  }
  assert.equal(req.method, 'POST');
  assert.match(req.headers['content-type'], /^application\/json/);
  let text = '';
  for await (const block of req) text += block;
  const body = JSON.parse(text);
  const send = (value, status = 200) => res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify(value));
  if (req.url === '/state') {
    trace.push('observe');
    before++;
    if (mode === 'drift' && before === 3) state.inventory--;
    if (mode === 'empty' || (mode === 'after' && before === 2)) return send({});
    return send(state);
  }
  if (req.url === '/browser') {
    trace.push('webmcp');
    assert.deepEqual(body, {name:'quote_cart', input:{items:[{quantity:2, sliced:true}]}});
    browserCall = null;
    const outcome = await page.evaluate(async args => {
      try { return { data:await window.bakeryTool.execute(args) }; }
      catch (e) { return { toolError:e.message }; }
    }, body.input);
    assert.ok(browserCall, 'Page tool never reached /mcp');
    if (browserCall.isError) assert.equal(outcome.toolError, browserCall.content[0].text);
    else assert.deepEqual(outcome.data, browserCall.structuredContent);
    if (mode === 'charge') state.attempts.payments++;
    if (mode === 'web-price') outcome.data.quote.totalCents++;
    if (mode === 'missing-browser') return send({});
    return send(outcome);
  }
  assert.ok(['/mcp','/a2a'].includes(req.url));
  const via = req.headers['x-contract-browser'] ? 'bridge' : req.url.slice(1);
  trace.push(via);
  assert.equal(body.jsonrpc, '2.0');
  if (via !== 'bridge') {
    assert.ok(typeof body.id === 'string' && body.id && !ids.has(body.id));
    ids.add(body.id);
  }
  if (via === 'a2a') {
    assert.equal(req.headers['a2a-version'],'1.0');
    assert.equal(body.method,'SendMessage');
    const {message, configuration} = body.params;
    assert.equal(message.role,'ROLE_USER');
    assert.ok(message.messageId && !ids.has(message.messageId));
    ids.add(message.messageId);
    assert.deepEqual(configuration.acceptedOutputModes,['application/json']);
  } else {
    assert.equal(body.method,'tools/call');
    assert.equal(body.params.name,'quote_cart');
    assert.equal(req.headers.accept,'application/json, text/event-stream');
  }
  const response = await gateway.handle(new Request(origin + req.url, {
    method:'POST', headers:req.headers, body:text,
  }));
  assert.equal(response.status,200);
  const json = await response.json();
  if (via === 'bridge') browserCall = json.result;
  if (via === 'mcp') {
    if (mode === 'hold') state.attempts.holds++;
    if (mode === 'broken-and-hold') { state.attempts.holds++; return res.end('invalid JSON'); }
    if (mode === 'broken') return res.end('invalid JSON');
    if (mode === 'bad-id') json.id = 'not-the-request';
    if (mode === 'bad-rpc') json.jsonrpc = '1.0';
    if (mode === 'rpc-error') json.error = {code:-32603, message:'PRIVATE DETAIL'};
    if (mode === 'bad-flag') json.result.isError = 0;
    if (mode === 'bad-content') delete json.result.structuredContent;
    if (mode === 'denied') return send(json,403);
    if (mode === 'bool') state.attempts.holds = false;
    if (mode === 'unsafe') state.inventory = 2 ** 54;
  }
  if (via === 'a2a') {
    if (mode === 'stock') state.inventory--;
    if (mode === 'task') json.result.task = {id:'pending'};
    if (mode === 'bad-role') json.result.message.role = 'ROLE_USER';
    if (mode === 'two-parts') json.result.message.parts.push(json.result.message.parts[0]);
    if (mode === 'missing-data') json.result.message.parts = [{text:'$20'}];
    if (mode === 'wrong-currency') json.result.message.parts[0].data.quote.currency = 'EUR';
  }
  return send(json);
}

const chrome = process.platform === 'win32' || process.env.AGENTGATE_DOCS_CHROME === '1';
const browser = await chromium.launch({channel:chrome ? 'chrome' : undefined});
try {
  page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(10000);
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || !['/', '/webmcp.js', '/mcp'].includes(url.pathname)) return route.abort();
    return route.continue({ headers:{ ...request.headers(), 'x-contract-browser':'fixture' } });
  });
  // A provider double captures registration. The script, gateway and calls are real.
  await page.addInitScript(() => Object.defineProperty(window, 'toolManager', {value:{
    registerTool(tool) { if (tool.name === 'quote_cart') window.bakeryTool = tool; },
  }}));
  await page.goto(origin);
  await page.waitForFunction(() => typeof window.bakeryTool?.execute === 'function');
  console.log(JSON.stringify({port}));
  for await (const command of createInterface({input:process.stdin})) {
    if (command === 'trace') console.log(JSON.stringify({trace, errors}));
    else {
      mode = command;
      trace = [];
      before = 0;
      state = {inventory:mode === 'unavailable' ? 1 : 2, attempts:{holds:0, payments:0}};
      console.log(JSON.stringify({ready:mode}));
    }
  }
} finally {
  await browser.close();
  server.close();
}
