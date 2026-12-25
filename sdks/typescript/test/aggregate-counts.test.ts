import test from 'node:test';
import assert from 'node:assert/strict';
import { dailyWriter, pagesCount, type PrivateStore } from '../../../demo/hosted/counts.ts';
import { createCatalogService } from '../../../demo/hosted/service.ts';

const origin = 'https://bdbrown4.github.io';
const url = 'https://agentgate-mentor-catalog.vercel.app/count';
const env = { VERCEL_ENV: 'production', BLOB_READ_WRITE_TOKEN: 'test' };
function browser(body: string, headers: Record<string,string> = {}, suffix = '') {
  return new Request(url + suffix, { method: 'POST', headers: { origin, ...headers }, body });
}
const ignore = () => {};

test('Pages can increment only two counters and supply no extra data', async () => {
  const hits: string[] = [];
  const count = (request: Request) => pagesCount(request, async v => { hits.push(v); }, ignore);
  for (const body of ['docs_view', 'playground_run']) {
    const response = await count(browser(body));
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.has('access-control-allow-credentials'), false);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const body of ['demo_tool','demo_list','docs_view\n','\uFEFFdocs_view','{}','', 'a'.repeat(500)]) {
    assert.equal((await count(browser(body))).status, 400);
  }
  const invalidHeaders: Record<string, string>[] = [
    {cookie:'private'}, {referer:'https://example.com'}, {authorization:'x'}, {'content-type':'application/json'},
  ];
  for (const headers of invalidHeaders) {
    assert.equal((await count(browser('docs_view',headers))).status, 400);
  }
  assert.equal((await count(browser('docs_view',{},'?url=example.com'))).status,400);
  for (const header of ['dnt','sec-gpc','x-agentgate-check']) {
    assert.equal((await count(browser('docs_view',{[header]:'1'}))).status,204);
  }
  assert.equal((await count(browser('docs_view',{origin:'https://example.com'}))).status,403);
  assert.equal((await count(new Request(url, {headers:{origin}}))).status,405);
  assert.deepEqual(hits,['docs_view','playground_run']);
});

function memory() {
  const objects = new Map<string,string>();
  const seen: {path: string; body: string; opts: Parameters<PrivateStore['put']>[2]}[] = [];
  const store: PrivateStore = {
    async get(path, opts) {
      assert.equal(opts.useCache,false);
      assert.equal(opts.access,'private');
      const content=objects.get(path);
      return content ? {stream:new Response(content).body,blob:{etag:content}} : null;
    },
    async put(path,body,opts) {
      if (objects.get(path)!==opts.ifMatch) throw Error('precondition failed');
      seen.push({path,body,opts});
      objects.set(path,body);
    },
  };
  return {store,objects,seen};
}

test('daily private files batch events, expire and use UTC. Preview builds and unknown events are excluded', async () => {
  let time=Date.parse('2026-12-19T23:59:59Z');
  const {store,seen}=memory();
  const write = dailyWriter(env,store,()=>time,0)!;
  const first = Promise.all([write('docs_view'),write('docs_view'),write('demo_list')]);
  time+=1000;
  await Promise.all([first,write('demo_tool'),write('not_allowed' as 'docs_view')]);
  await write('playground_run');
  assert.equal(seen.length,3);
  assert.equal(seen[0].path,'ag/daily/2026-12-19.json');
  assert.equal(seen[1].path,'ag/daily/2026-12-20.json');
  assert.equal(seen[0].opts.allowOverwrite,false);
  assert.equal(seen[2].opts.ifMatch,seen[1].body);
  for (const {opts} of seen) {
    assert.equal(opts.access,'private');
    assert.equal(opts.addRandomSuffix,false);
    assert.equal(opts.ttlDays,89);
  }
  assert.deepEqual(JSON.parse(seen[0].body),{date:'2026-12-19',writes:1,docs_view:2,playground_run:0,demo_discovery:0,demo_list:1,demo_tool:0});
  assert.deepEqual(JSON.parse(seen[2].body),{date:'2026-12-20',writes:2,docs_view:0,playground_run:1,demo_discovery:0,demo_list:0,demo_tool:1});
  assert.equal(dailyWriter({...env,VERCEL_ENV:'preview'},store),undefined);
  assert.equal(dailyWriter({...env,BLOB_READ_WRITE_TOKEN:''},store),undefined);
});

test('MCP lifetime includes the background write without waiting on storage or passing the response to it', async () => {
  const jobs: Promise<void>[] = [];
  const {store, seen}=memory();
  const write = dailyWriter(env,store,Date.now,0)!;
  const site = new URL(url).origin;
  const serve = createCatalogService(site,write,task=>jobs.push(task));
  const result = await serve(new Request(site+'/mcp',{
    method:'POST',headers:{'content-type':'application/json',accept:'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:'private',method:'tools/call',params:{name:'get_product',arguments:{id:'olive-oil'}}}),
  }));
  assert.equal((await result.json()).result.structuredContent.stock,8);
  assert.equal(jobs.length,1);
  await Promise.all(jobs);
  assert.equal(seen.length,1);
  assert.equal(JSON.parse(seen[0].body).demo_tool,1);
  assert.doesNotMatch(seen[0].body,/private|olive-oil|get_product|stock/);
});

test('conditional write conflicts merge at most once, ambiguous errors drop the batch and pause writes', async () => {
  const {store,seen,objects} = memory();
  let tries = 0;
  const write = dailyWriter(env,{...store,async put(path,body,opts){
    tries++;
    if(tries===1){
      objects.set(path,JSON.stringify({...JSON.parse(body),docs_view:5}));
      throw Error('Blob already exists');
    }
    if(tries===3)throw Error('timeout');
    await store.put(path,body,opts);
  }},Date.now,0)!;
  await write('docs_view');
  await write('docs_view');
  await write('docs_view');
  assert.equal(tries,3);
  assert.equal(JSON.parse(seen[0].body).docs_view,6);
});

test('daily budget covers concurrent workers and resets the following day', async () => {
  let time = 0;
  const {store,seen}=memory();
  const run = () => dailyWriter(env,store,()=>time,0)!;
  const write = run();
  for (let i=0;i<20;i++) await write('docs_view');
  await run()('demo_tool');
  assert.equal(seen.length,18);
  time+=86400000;
  await write('demo_list');
  assert.equal(seen.length,19);
});
