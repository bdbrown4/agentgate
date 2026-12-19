import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { publicDocumentHandler, type PublicDocument } from '../src/public-documents.ts';
import { contentSignal, contentSignalHeaders } from '../src/signals.ts';
import { createAgentCounter, type AgentCount } from '../src/traffic.ts';

const site = { name: 'Bakery', url: 'https://shop.example' };
const origin = 'https://reader.example';
const gateway = createAgentGateway({
  auth: { required: false, keys: [{ key: 'local-fixture-only', name: 'fixture', scopes: ['private'] }] },
  site, basePath: '/v1', guides: { agents: true, agentsMarkdown: true, llmsTxt: true },
  mcp: { tools: [{ name: 'internal', description: 'private', scopes: ['private'],
    inputSchema: { type: 'object', properties: {} }, handler: () => { throw Error('never called'); } }] },
});
const req = (path: string, method = 'GET', headers: Record<string, string> = {}) =>
  new Request(site.url + path, { method, headers: { origin, ...headers } });

test('public documents are selected explicitly and keep the anonymous view', async () => {
  const read = publicDocumentHandler(gateway, {
    documents: ['llms', 'agents-md', 'agents', 'catalog', 'a2a-card', 'a2a-alias', 'webmcp-script', 'mcp-connection-card',
      'mcp-connection-alias'],
    origins: [origin], signals: { search: 'yes' },
  });
  for (const path of ['/llms.txt', '/agents.md', '/agents', '/.well-known/ai-catalog.json', '/mcp/server-card',
      '/.well-known/mcp/server-card.json', '/.well-known/agent-card.json', '/.well-known/agent.json', '/webmcp.js']) {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const result = await read(req('/v1' + path, method));
      assert.ok(result, path);
      assert.equal(result.status, method === 'OPTIONS' ? 204 : 200);
      assert.equal(result.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(result.headers.get('Access-Control-Allow-Credentials'), null);
      assert.match(result.headers.get('vary')!, /Origin/);
      assert.match(result.headers.get('Access-Control-Expose-Headers')!, /X-Markdown-Tokens/);
      assert.equal(result.headers.get('Content-Signal'), 'search=yes');
      if (method === 'GET') assert.doesNotMatch(await result.text(), /\binternal\b/);
      else assert.equal(result.body, null);
    }
  }
  assert.equal((await read(req('/v1/agents', 'GET', { accept:'text/markdown' })))?.headers.get('content-type')?.split(';')[0], 'text/markdown');
  assert.equal((await read(req('/v1/agents.md', 'GET', { origin:'https://elsewhere.example' })))?.status, 403);
  assert.equal((await read(req('/v1/llms.txt','OPTIONS',{'Access-Control-Request-Headers':'Authorization'})))?.status,403);
  assert.equal((await read(req('/v1/llms.txt','OPTIONS',{'Access-Control-Request-Method':'POST'})))?.status,403);
});

test('public A2A cards retain both representation headers through an anonymous renderer', async () => {
  const path = '/v1/.well-known/agent-card.json';
  const read = publicDocumentHandler(gateway, {
    documents: ['a2a-card'], origins: [origin],
    render: request => {
      assert.deepEqual([...request.headers], [['a2a-version', '1.0'], ['accept', 'application/json']]);
      return new Response('{}', { headers: { Vary: 'Origin, accept' } });
    },
  });
  const result = await read(req(path, 'HEAD', { 'A2A-Version': '1.0', accept: 'application/json', cookie: 'ignored' }));
  assert.equal(result?.body, null);
  assert.equal(result?.headers.get('vary'), 'Origin, accept, A2A-Version');
  const options = await read(req(path, 'OPTIONS', { 'Access-Control-Request-Headers': 'A2A-Version, Accept' }));
  assert.equal(options?.status, 204);
  assert.equal(options?.headers.get('access-control-allow-headers'), 'accept, a2a-version');
});

test('only fixed enabled public documents qualify, never caller-specific cards or business requests', async () => {
  const read = publicDocumentHandler(gateway, { documents: ['llms'], origins: ['*'] });
  for (const path of ['/llms.txt','/v1/agents','/v1/agents.md','/v1/mcp','/v1/.well-known/mcp-server-card.json',
      '/v1/a2a','/v1/payments','/v1/checkout','/v1/approvals','/v1/custom']) {
    for (const method of ['GET','HEAD','POST','OPTIONS']) assert.equal(await read(req(path,method)),undefined);
  }
  assert.equal(await read(req('/v1/llms.txt','POST')),undefined);
  for (const value of ['mcp-tool-card','mcp','/checkout','unknown']) {
    assert.throws(() => publicDocumentHandler(gateway, { documents: [value as PublicDocument], origins: ['*'] }));
  }
  const disabled = createAgentGateway({site, surfaces:{llmsTxt:false}});
  disabled.route('GET','/llms.txt', () => new Response('host-only'));
  const none = publicDocumentHandler(disabled, {documents:['llms'],origins:['*']});
  assert.equal(await none(req('/llms.txt')),undefined);
});

test('the public renderer selects the slash alias and connection card independently', async () => {
  const path = req('/v1/.well-known/mcp/server-card.json');
  const canonical = publicDocumentHandler(gateway, { documents: ['mcp-connection-card'], origins: ['*'] });
  assert.equal(await canonical(path), undefined);
  const alias = publicDocumentHandler(gateway, { documents: ['mcp-connection-alias'], origins: ['*'] });
  assert.equal(await alias(req('/v1/mcp/server-card')), undefined);
  assert.equal(await alias(req('/v1/.well-known/mcp-server-card.json')), undefined);
  assert.equal(await alias(req('/v1/.well-known/mcp/server-card.json', 'POST')), undefined);
  assert.equal((await alias(path))?.status, 200);
});

test('a custom public renderer receives just a clean GET with representation headers', async () => {
  const read = publicDocumentHandler(gateway, { documents: ['agents-md'], origins:['*'], signals:{search:'yes'},
    render: request => {
      assert.equal(request.url, site.url+'/v1/agents.md');
      assert.equal(request.method,'GET');
      assert.deepEqual([...request.headers], [['accept','text/markdown']]);
      return new Response('hello', {headers:{'Content-Signal':'search=no',Vary:'Accept'}});
    } });
  const r = await read(req('/v1/agents.md?ignore=1','HEAD',{accept:'text/markdown', cookie:'demo=1', 'x-test':'demo'}));
  assert.equal(r?.headers.get('content-signal'),'search=no');
  assert.equal(r?.headers.get('vary'),'Accept');
  assert.equal(r?.headers.get('access-control-allow-origin'),'*');
  assert.equal(r?.body,null);
  for (const headers of [new Headers({'Set-Cookie':'demo=1'}),new Headers({Vary:'Accept, Authorization'})]) {
    const guarded=publicDocumentHandler(gateway, {documents:['llms'],origins:['*'],render:()=>new Response('private',{headers})});
    const response=await guarded(req('/v1/llms.txt'));
    assert.equal(response?.status,403);
    assert.equal(response?.headers.get('Access-Control-Allow-Origin'),null);
    assert.equal(response?.body,null);
  }
});

test('signals opt in explicitly and do not overwrite existing host preferences',()=>{
  assert.equal(contentSignalHeaders({}).has('Content-Signal'),false);
  assert.equal(contentSignal({'ai-train':'no'}),'ai-train=no');
  assert.equal(contentSignal({'ai-train':'yes',search:'yes','ai-input':'yes'}),'search=yes, ai-input=yes, ai-train=yes');
  assert.throws(()=>contentSignal({'ai-input':'maybe' as 'yes'}));
  assert.equal(contentSignalHeaders({search:'yes'},{'Content-Signal':'search=no'}).get('content-signal'),'search=no');
});

test('counters export only bounded deltas, ignore unknown surfaces and deduplicate rewrites in either order',()=>{
  const events:AgentCount[]=[];
  const counter=createAgentCounter({basePath:'/v1/',onCount: event=>events.push(event)});
  const outer=req('/product/private?ignored=1','GET',{'user-agent':'demo'});
  const inner=req('/v1/agents.md');
  counter.record(inner,200,{original:outer});
  counter.record(outer,200,{markdown:true});
  const other=req('/about');
  counter.record(other,200,{markdown:true});
  counter.record(req('/v1/agents.md'),200,{original:other});
  counter.record(req('/v1/mcp?ignored=1','POST'),429);
  counter.record(req('/v1/mcp','OPTIONS'),204);
  counter.record(req('/private'),200);
  counter.record(req('/v1/mcp','POST'),429);
  const h=events[0].hour;
  assert.equal(h % 3600000,0);
  assert.deepEqual(events,[
    {hour:h,surface:'agents-md',method:'GET',outcome:'served',count:1},
    {hour:h,surface:'markdown',method:'GET',outcome:'served',count:1},
    ...Array(2).fill({hour:h,surface:'mcp',method:'POST',outcome:'error',count:1}),
  ]);
  assert.equal(counter.snapshot()[2].count,2);
  counter.snapshot()[2].count=42;
  assert.equal(counter.snapshot()[2].count,2);
});

test('counter buckets expire while the sink is unavailable',async t=>{
  const start=Date.UTC(2026,1,1);
  t.mock.timers.enable({apis:['Date'],now:start});
  assert.throws(()=>createAgentCounter({hours:25}));
  const counter=createAgentCounter({hours:2,onCount:()=>{throw Error('offline')}});
  for(let i=0;i<48;i++) {
    counter.record(req('/llms.txt','HEAD'),200);
    t.mock.timers.tick(3600000);
  }
  assert.equal(counter.snapshot().length,1);
  t.mock.timers.tick(3600000);
  assert.deepEqual(counter.snapshot(),[]);
  createAgentCounter({onCount:async()=>{throw Error('offline')}}).record(req('/agents.md'),200);
  await new Promise<void>(resolve=>setImmediate(resolve));
});

test('discovery counters distinguish both connection paths, tool inventory and Markdown without request data', () => {
  const events: AgentCount[] = [];
  const counts = createAgentCounter({ onCount: delta => events.push(delta) });
  const paths = ['/.well-known/ai-catalog.json', '/mcp/server-card', '/.well-known/mcp/server-card.json',
    '/.well-known/mcp-server-card.json', '/llms.txt'];
  for (const path of paths) {
    counts.record(req(path + '?session=private', 'GET', { 'user-agent': 'private', cookie: 'private' }), 200);
  }
  counts.record(req('/'), 200);
  counts.record(req('/.well-known/mcp/server-card.json', 'POST'), 405);
  counts.record(req('/.well-known/other.json'), 404);
  counts.record(req('/'), 200, { markdown: true });
  assert.deepEqual(events.map(event => event.surface),
    ['catalog', 'mcp-connection-card', 'mcp-connection-alias', 'mcp-tool-card', 'llms', 'markdown']);
  assert.deepEqual(counts.snapshot(), events);
  assert.doesNotMatch(JSON.stringify(events), /private|\.well-known|\/|cookie|user-agent/);
});

test('domain-root counts are opt-in, prefix aware and preserve external labels across rewrites', () => {
  const catalog = '/.well-known/ai-catalog.json';
  const alias = '/.well-known/mcp/server-card.json';
  const tool = '/.well-known/mcp-server-card.json';
  const normal = createAgentCounter({ basePath: '/api' });
  for (const path of ['/', catalog, alias, tool]) normal.record(req(path), 200);
  assert.deepEqual(normal.snapshot(), []);
  const root = createAgentCounter({ domainRoot: true });
  for (const path of [catalog, alias, tool]) root.record(req(path), 200);
  assert.deepEqual(root.snapshot().map(e => e.surface), ['catalog', 'mcp-connection-alias', 'mcp-tool-card']);

  const mounted = createAgentCounter({ domainRoot: true, basePath: '/api' });
  mounted.record(req('/?q=private'), 200);
  mounted.record(req('/'), 200, { markdown: true });
  mounted.record(req('/', 'POST'), 405);
  mounted.record(req('/unknown'), 404);
  mounted.record(req(catalog), 404);
  mounted.record(req('/api' + catalog), 200);
  const original = req(alias, 'HEAD');
  mounted.record(req('/api/mcp/server-card'), 200, { original });
  mounted.record(original, 200);
  mounted.record(req('/api' + alias), 200);
  mounted.record(req(tool), 200);
  mounted.record(req('/api' + tool), 200);
  assert.deepEqual(mounted.snapshot().map(e => [e.surface, e.method, e.outcome, e.count]), [
    ['homepage', 'GET', 'served', 1], ['markdown', 'GET', 'served', 1],
    ['root-catalog', 'GET', 'error', 1], ['catalog', 'GET', 'served', 1],
    ['root-mcp-connection-alias', 'HEAD', 'served', 1], ['mcp-connection-alias', 'GET', 'served', 1],
    ['root-mcp-tool-card', 'GET', 'served', 1], ['mcp-tool-card', 'GET', 'served', 1],
  ]);
});
