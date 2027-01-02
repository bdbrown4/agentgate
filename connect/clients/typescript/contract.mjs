// This peer runs the installed TypeScript tarball from npm pack.
import { readOnly } from './read-only.mjs';
import { transaction } from './transaction.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { env } from 'node:process';

const require = createRequire(resolve(env.AGENTGATE_TEST_INSTALL ?? 'connect/artifacts/installed', 'test.cjs'));
const sdk = require('@bdbrown4/agentgate');
const withState = backend => require('@bdbrown4/agentgate/state/' + backend);
let store, close;

async function open(kind, table) {
  await close?.();
  close = null;
  if (kind === 'memory') {
    store = new sdk.MemoryStore();
    close = () => store.dispose();
  } else if (kind === 'sqlite') {
    const db = new DatabaseSync(env.AGENTGATE_TEST_SQLITE);
    db.exec('PRAGMA busy_timeout=10000');
    close = () => db.close();
    store = withState(kind).createSqliteStore(db, {table});
  } else if (kind === 'redis') {
    const {createClient} = await import('redis');
    const db = await createClient({url: env.AGENTGATE_TEST_REDIS_URL}).connect();
    close = () => db.close();
    store = withState(kind).createRedisStore(db, {prefix: table + ':'});
  } else if (kind === 'postgres') {
    const {Pool} = await import('pg');
    const db = new Pool({connectionString: env.AGENTGATE_TEST_POSTGRES_URL, max:4});
    close = () => db.end();
    store = withState(kind).createPostgresStore(db, {table});
  } else throw Error('Unknown backend');
  return store.takeIsAtomic;
}

const principal = c => c && ({ id:c, name:c, scopes:c === 'admin' ? ['operations:admin'] : [], anonymous:false });
async function journal(c) {
  const j = new sdk.OperationJournal({store});
  const who = principal(c.caller);
  try {
    switch (c.action) {
      case 'begin': return await j.begin({id:c.id,tool:c.tool,principal:who,args:c.args,upstreamIdempotent:c.safe});
      case 'get': case 'status': case 'cancel': return await j[c.action](c.id,who);
      case 'start': case 'fenceLegacyId': return await j[c.action](c.id);
      case 'markUnknown': case 'fail': case 'succeed': return await j[c.action](c.id,c.detail);
      case 'reconcile': return await j.reconcile(c.id,c.outcome);
      case 'retry': return await j.retry(c.id,{caller:who,force:c.force});
      case 'stable': return {encoded:sdk.stableStringify(c.args),hash:sdk.hashArguments(c.args)};
      default: throw Error('Unknown journal action');
    }
  } catch (e) {
    if (['OperationConflictError','OperationTransitionError','OperationOwnershipError'].includes(e.name)) return {error:e.name};
    throw e;
  }
}

function policy(c) {
  const p = new sdk.ToolPolicy(c.rules,{isReadOnly:tool => tool==='read',defaultEffect:c.fallback});
  let previous;
  return c.steps.map(step=>{
    const who = {...principal(step.caller), scopes:step.scopes};
    switch(step.op){
      case 'revoke': return p.revoke(step.tool);
      case 'add': p.addRule(step.rule); return p.rules().length;
      case 'pause': p.pause(); return p.paused;
      case 'resume': p.resume(); return p.paused;
      case 'consume': return p.consume(step.tool,who,previous);
      default: {
        const d=p[step.op](step.tool,who);
        previous=d.rule;
        return [d.effect,d.reason,!!d.consumed];
      }
    }
  });
}

const fixtureUrl='https://review.example';
async function exchange(g,c) {
  const req = new Request(fixtureUrl + c.path, {method:c.method,headers:c.headers,body:c.body ?? undefined});
  const res = await g.handle(req,{remoteAddress:c.remote??'127.0.0.1'});
  return {status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()};
}
function reviewer(id) {
  return id && ({...principal(id), tenant:id==='outside'?'other':'bakery',
    scopes:id==='admin'?['approvals:admin']:[]});
}

async function approval(c) {
  if (c.action === 'http') {
    const grant = {csrfSecret:'fixture-only',path:'/review',separateRequester:true,require:['reserve'],
      describe:()=> 'Hold <one> loaf.',
      ...(c.noSession ? {} : {authenticateApprover:req=>reviewer(req.headers.get('x-reviewer'))}),
      channels:[{name:'offline',deliver:()=>undefined},
        {name:'host',deliver: d=>d.arguments.channel ? {isError:true,content:[{type:'text',text:'Sent'}]}:undefined}]};
    const events = [];
    const mcpAnalytics = c.analytics && sdk.createMcpAnalytics({
      classify(req) {
        const hint = req.headers.get('x-hint');
        if (hint === 'throw') throw Error('classifier offline');
        return hint;
      },
      onCount(row) { events.push(row); throw Error('sink offline'); },
    });
    const g = sdk.createAgentGateway({site:{url:fixtureUrl,name:'Approval test'},basePath:'/api',state:store,mcpAnalytics,
      rateLimit:false,auth:{verify:key=>['alice','bob'].includes(key)?reviewer(key):undefined},approvals:grant,
      mcp:{tools:[{name:'reserve',description:'Request a hold',public:true,
        inputSchema:{'~standard':{version:1,vendor:'fixture',validate:args=>({
          value:args.quantity===undefined?args:{units:Number(args.quantity)},
        })}},
        handler:async args=>({content:[{type:'text',text:'Executed'}],structuredContent:{executed:await store.incr('effects'),units:args.units}})}]}});
    if (mcpAnalytics) {
      g.registry.tools.register({name:'quote', description:'Local quote', public:true, inputSchema:{type:'object'},
        handler:args=>({content:[{type:'text',text:'private'}], isError:args.fail === true, structuredContent:{approval:{status:"pending"}}})},'fixture');
      const responses=[];
      for(const request of c.analytics) responses.push(await exchange(g,request));
      return {events, snapshot:mcpAnalytics.snapshot(), responses};
    }
    return exchange(g,c);
  }
  const gate = new sdk.ApprovalGate({store,url:id=>fixtureUrl+'/api/review/'+id,ttlMs:c.ttlMs,pendingLimit:c.limit??100});
  switch(c.action){
    case 'check': return gate.check(reviewer(c.caller),c.tool,c.args,{revision:c.revision,independent:c.independent});
    case 'get': return gate.get(c.id);
    case 'decide': return gate.decide(c.id,c.decision,reviewer(c.reviewer));
    case 'revoke': return gate.revoke(c.id);
    default: throw Error('Invalid approval action');
  }
}

async function rate(c) {
  let checked = 0;
  const g = sdk.createAgentGateway({site:{url:fixtureUrl,name:'Quota test'},
    rateLimit:{max:c.max,windowMs:c.windowMs,store:c.local?undefined:store,trustProxy:c.trust===true},
    auth:{required:!!c.required,keys:[{key:'static'}],verify:async key=>{
      checked++;
      if(c.parallel) await new Promise(resolve=>setTimeout(resolve,150));
      return ['alice','renewed','bob'].includes(key)?reviewer(key==='renewed'?'alice':key):undefined;
    }}});
  const replies=[];
  if (c.parallel) replies.push(...await Promise.all(c.requests.map(x=>exchange(g,x))));
  else for(const req of c.requests) replies.push(await exchange(g,req));
  return {checked,replies};
}

async function auth(c) {
  const auth = c.endpoint
    ? sdk.introspectionAuthenticator({clientId:'app', clientSecret:'secret', ...c})
    : sdk.jwtAuthenticator(c);
  const check=async token => {
    const req = new Request(fixtureUrl,{headers:{authorization:'Bearer '+token}});
    try { return (await auth.authenticate(req)) ?? null; }
    catch { return {error:'temporarily_unavailable',status:503}; }
  };
  if (c.parallel) return Promise.all(c.tokens.map(check));
  const out=[];
  for(const t of c.tokens) out.push(await check(t));
  return out;
}

async function oauth(c) {
  const keys = [
    {key:'alice',scopes:['quote','stock']}, {key:'bob',scopes:['quote']}, {key:'all',scopes:['*']}
  ].filter(x=>x.key!==c.removed);
  const permitted = c.consent;
  const oauth = {store,refreshTokenTtlMs:c.refreshMs,refreshFamilyTtlMs:c.familyMs,
    accessTokenTtlMs:c.accessMs, codeTtlMs:c.codeMs, allowWildcardScope:c.wildcard,
    allowClientMetadataDocuments:c.cimd, clientMetadataHosts:['app.example'],
    fetch:async (url,init)=>c.metadataOffline ? new Response(null,{status:503}) : Response.json({client_id:url,redirect_uris:['https://app.example/return']}),
    ...(permitted ? {onAuthorize:({scopes}) => {
      if(permitted==='deny') return false;
      if(permitted==='login') return new Response('Login requested',{status:403});
      if(permitted==='once') return ['quote'];
      return {subject:'user & <A> 🥞',scopes:['quote']};
    },onRefresh:({subject})=>permitted==='user'&&subject==='user & <A> 🥞'}:{})};
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'OAuth test'},basePath:'/api',
    state:store,rateLimit:false,auth:{keys,required:true, audience:c.resources??[fixtureUrl+'/api/mcp',fixtureUrl+'/api/a2a'],
      ...(c.external?{authorizationServer:['https://id.example']}:{oauth})}});
  if(c.verify) return (await g.oauth.verifyAsync(c.verify))??null;
  return exchange(g,c);
}

async function tasks(c) {
  if(c.action==='reply') return {modes:sdk.a2aReplyModes(c.modes),parts:sdk.a2aReplyParts(c.value,c.modes)};
  if(c.action==='evict') {
    const storage=new sdk.MemoryTaskStore(2);
    for (const id of ['a','b','a','c']) storage.set({id});
    return ['a','b','c'].map(id=>Boolean(storage.get(id)));
  }
  const tasks=sdk.createStateTaskStore(store,{ttlSeconds:c.ttlMs?c.ttlMs/1000:undefined});
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'A2A test'},state:store,rateLimit:false,
    auth:{keys:[{key:'alice',scopes:['talk']},{key:'bob'}],required:!c.allowAnonymous},
    a2a:{store:tasks,scopes:c.scopes,onMessage:()=>c.event}});
  return exchange(g,c);
}

function markup(c) {
  try {
    switch(c.action) {
    case 'product': case 'menu': {
      const result=c.action==='product'?sdk.catalogProductJsonLd(c.business,c.item):sdk.catalogMenuJsonLd(c.business,c.items,c.menuName);
      const raw=sdk.serializeJsonLd(result);
      return {result:JSON.parse(raw), safe:!raw.includes('<')};
    }
    case 'form': {
      const f=sdk.webMcpForm(c.form);
      return {form:f.form, fields:c.fields.map(v=>f.field(v.name,v))};
    }
    case 'signals': return Object.fromEntries(sdk.contentSignalHeaders(c.signals,c.headers));
    case 'format': {
      let calls=0;
      const value=sdk.selectResponse(c.value,c.mode,record=>{calls++;return sdk.pickFields(record,c.fields)});
      return {calls,value};
    }
    }
  } catch {return {invalid:true}}
  throw Error('unknown markup operation');
}

async function links(c) {
  try {
    if (c.action==='markdown') {
      const headers = new Headers(c.headers);
      headers.set('accept', c.accept);
      const req = new Request(fixtureUrl, {method:c.method,headers});
      const tokens = c.exact != null ? () => c.exact : c.tokens;
      let rendered = 0;
      const result=await sdk.markdownPage(req,{render:()=>{rendered++;return c.body},headers:c.headers,tokens});
      return {rendered,preferred:sdk.prefersMarkdown(c.accept),...(result&&{body:await result.text(),headers:Object.fromEntries(result.headers)})};
    }
    const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'Buns & rolls'},basePath:'/api',
      guides:{agents:true,agentsMarkdown:true},rateLimit:false,surfaces:Object.fromEntries((c.off??[]).map(k=>[k,false]))});
    const options={absolute:c.absolute,...(c.page && {page:c.page})};
    const headers=sdk.agentDiscoveryHeaders(g,{...options,link:c.link,vary:c.vary});
    const again=sdk.agentDiscoveryHeaders(g,{...options,...headers});
    return {targets:sdk.discoveryLinks(g,options),head:sdk.agentHeadTags(g,options),headers,again,
      parsed:sdk.parseLinkHeader(headers.link),notice:sdk.agentNotice(g,{...options,...c.notice}),
      robots:sdk.agentRobotsTxt(g),tag:sdk.catalogLinkTag(g)};
  } catch {return {invalid:true}}
}

async function traffic(c) {
  try{
    if(c.action==='count'){
      const events=[];
      const counter=sdk.createAgentCounter({basePath:c.basePath,hours:c.hours,domainRoot:c.domainRoot,
        onCount:e=>{events.push(e); if(c.broken)throw Error('offline')}});
      const reqs=c.requests.map(([method,path])=>new Request(fixtureUrl+path,{method,headers:{'x-api-key':'private'}}));
      for (const [i,status,original,markdown] of c.calls) {
        counter.record(reqs[i],status,{original:reqs[original],markdown});
      }
      return {events,snapshot:counter.snapshot()};
    }
    const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'Bakery'},basePath:'/api',guides:{agents:true,agentsMarkdown:true},
      surfaces:Object.fromEntries((c.off??[]).map(k=>[k,false])),rateLimit:false});
    if (c.custom) g.route('GET','/api/llms.txt',()=>new Response('secret'));
    let seen=null;
    const handle=sdk.publicDocumentHandler(g,{documents:c.documents,origins:c.origins,signals:c.signals,
      render:!c.render?undefined:req=>{
        seen={url:req.url,method:req.method,headers:Object.fromEntries(req.headers)};
        return new Response('static',{headers:c.extra});
      }});
    const r=await handle(new Request(fixtureUrl+c.path,{method:c.method,headers:c.headers}));
    if(!r)return {skip:true};
    return {status:r.status,headers:Object.fromEntries(r.headers),body:(await r.text()).length>0,seen};
  } catch {return {invalid:true}}
}

async function guides(c){
  const tools=c.tools.map(tool=>({...tool,inputSchema:{type:"object"},handler:()=>{throw Error("no calls")}}));
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:c.name,description:c.description},
    basePath:c.basePath,guides:c.guides,rateLimit:false,auth:{keys:[{key:"test",scopes:["admin"]}],required:c.required},
    approvals:{},state:store,surfaces:Object.fromEntries(c.off.map(k=>[k,false])),mcp:{tools}});
  const description=sdk.buildPublicDescription(g,{facts:c.extraFacts});
  const llms=await g.handle(new Request(fixtureUrl+g.path('/llms.txt')));
  const card=sdk.buildMcpServerCard(g);
  return {description,visible:card.tools?.map(t=>t.name)??[],markdown:sdk.renderAgentsMarkdown(description),guide:sdk.renderLlmsTxtGuide(description),
    page:sdk.renderAgentsPage(description),minimal:sdk.renderLlmsTxt(c.minimal),
    hosted:g.options.surfaces.llmsTxt?await llms.text():null};
}

async function openapi(c) {
  try {
    const tools=sdk.importOpenApiTools({
      document:c.raw ? JSON.stringify(c.doc) : c.doc,parseDocument:JSON.parse,
      baseUrl:c.endpoint,filter:o=>o.operationId!=='omit',
      ...(c.rename?{name:o=>'new!'+(o.operationId??'daily')}:{}),
      headers:()=>({'X-Host-Code':'host'}),upstreamAuth:{value:async()=>'Bearer service-test'},
      public:()=>!c.implicit,includeSensitiveHeaders:c.sensitive,
      scopes:o=>['create','private'].includes(o.operationId)?['api']:[],
      requireApproval:o=>o.method==='delete',
    });
    const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'Import'},rateLimit:false,approvals:{},
      auth:{keys:[{key:'agent-key',scopes:['api']}]},mcp:{tools}});
    return await exchange(g,c);
  } catch {return {invalid:true};}
}

async function plugins(c) {
  const events=[];
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'Plugins'},rateLimit:false,
    onEvent:e=>events.push(e),
    auth:{keys:[{key:'trusted',scopes:['read']}]}});
  const replies=()=>Promise.all(c.requests.map(r=>exchange(g,r)));
  const key=(c.prefix?c.prefix+'__':'')+'list';
  const t=g.registry.tools;
  const r={before:await replies(),revisions:[t.revision],blocked:false,duplicate:false};
  const add=(owner,scoped,more=false,implicit=false)=>g.use({name:owner,namespace:c.prefix,setup(api){
    api.tool({name:'list',inputSchema:{type:'object'},...(scoped?{scopes:['read']}:implicit?{}:{public:true}),
      handler:()=>({content:[{type:'text',text:scoped?'new':'old'}]})});
    if(more){
      api.resource({uri:'shop://menu',name:'Menu',read:()=>({contents:[]})});
      api.prompt({name:'browse',get:()=>({messages:[]})});
      api.skill({id:'suggest',name:'Suggest',description:'Suggest an item.'});
    }
  }});
  add('catalog',false,true);
  try{add('conflict',false);}catch(e){r.duplicate=e.existingOwner==='catalog'&&e.newOwner==='conflict';}
  r.open=await replies();
  r.owners=['tools','resources','prompts','skills'].map(k=>{const reg=g.registry[k],item=reg.list()[0];return reg.ownerOf(item.uri??item.id??item.name);});
  r.revisions.push(t.revision);
  r.removed=t.unregister(key);r.missing=t.unregister(key);
  try{add('unclassified',false,false,true);}catch{r.blocked=true;}
  r.deleted=await replies();
  r.revisions.push(t.revision);add('private',true);
  r.scoped=await replies();
  r.revisions.push(t.revision);
  r.events=events;
  return r;
}

async function routing(c) {
  const tokens = c.counter === 'bytes' ? text => Buffer.byteLength(text) + 7 :
    Number.isInteger(c.counter) ? () => c.counter : c.counter;
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:c.siteName ?? "Routes",description:c.description},basePath:"/api",rateLimit:false,
    a2a:{skills:c.skills},mcp:{serverInfo:c.server, protocolVersions:c.versions, instructions:c.instructions},
    guides: {agents:true, agentsMarkdown:true, llmsTxt:c.rich, tokens},
    cors:{origins:c.origins,allowPrivateNetwork:c.private},auth:{keys:[{key:"read"}],required:true}});
  const output=label=>new Response(label,{headers:{"x-renderer":label}});
  g.route("GET",g.path("/stock/*"),()=>output("first"));
  g.document(g.path("/stock/today"),()=>output("shadowed"));
  g.document(g.path("/notice/"),()=>output("shared"));
  g.document(g.path("/report"),async(_,auth)=>{
    const checked=await auth();
    return checked.response??output("private")
  },true);
  g.route("ANY",g.path("/v1/*"),()=>output("any"));
  return {paths:c.paths.map(p=>[g.matchesPath(p),g.isDocument(p)]),
    replies:await Promise.all(c.requests.map(r=>exchange(g,r)))};
}

function governance(c){
  const api=require('@bdbrown4/agentgate/governance');
  if(c.action==='read'){
    try{
      return c.next ? api.compareGovernanceReports(c.report,c.next) : api.summarizeGovernanceReport(c.report);
    }catch{return null}
  }
  const unavailable=()=>{throw Error('Host callback ran during governance capture')};
  const site={url:fixtureUrl,name:'Policy'};
  if(c.mode==='empty')return api.buildGovernanceReport(sdk.createAgentGateway({site,state:store}),c.labels);
  const count=api.createGovernanceCounter();
  for(const type of ['request','tool_call','approval','a2a_message','tool_call','unrelated'])count.onEvent({type,agent:'do-not-log-this'});
  const rule=c.mode==='dynamic'?unavailable:c.mode==='all'?['*']:['reserve'];
  const g=sdk.createAgentGateway({site,state:store,
    access:{requireExplicitPolicy:c.mode!=='legacy'},rateLimit:{max:20,windowMs:30000,trustProxy:true,store},
    cors:{origins:['*','https://reader.example','https://buyer.example'],allowPrivateNetwork:true},
    mcp:{allowedHosts:['mirror.example','proxy.example:8443']},
    auth:{keys:[{key:'do-not-log-this'}],required:true},a2a:{scopes:['tasks']},onEvent:count.onEvent,
    approvals:{require:rule,ttlMs:45000,separateRequester:true},
    hooks:{beforeToolCall:unavailable,afterToolCall:unavailable}});
  g.use({name:"shop", setup(api){
    const tool={inputSchema:{type:'object'},handler:unavailable};
    api.tool({...tool,name:'reserve',scopes:['shop:write','do-not-log-this secret'],title:'do-not-log-this 🍞'});
    api.tool({...tool,name:'quote',public:true,annotations:{readOnlyHint:true,title:'Price'}});
    api.tool({...tool,name:'mail',public:true,requiresApproval:true});
    if(c.mode==='legacy') api.tool({...tool,name:'old'});
    api.resource({uri:'doc://do-not-log-this',name:'Manual',scopes:['docs'],read:unavailable});
    api.prompt({name:'browse',get:unavailable});
    api.skill({id:'suggest',name:'Suggest',description:'Suggest an item.'});
  }});
  return api.buildGovernanceReport(g,{...c.labels,activity:count.snapshot()});
}

async function federation(c) {
  const f=require('@bdbrown4/agentgate/federation');
  const events=[];
  let checks=0,credentials=0,inventory;
  try {
    if(c.action==='diff')return f.compareFederationInventories(c.approved,c.candidate);
    const enabled=()=>{
      checks++;
      if(c.switch==='error')throw Error('host only');
      return c.switch!=='stop'||checks<=c.stopAt;
    };
    const source=s=>{
      if(!c.service)return s;
      return {...s,headers(){
        credentials++;
        return {authorization:'Bearer operator','x-service':'gateway',cookie:'host-only',host:'no-site.invalid',
          'mcp-session-id':'bogus','proxy-authorization':'private','mcp-name':'bogus','a2a-version':'bogus'};
      }};
    };
    const options={site:{name:'Federation',url:fixtureUrl},rateLimit:false,state:store,surfaces:c.surfaces,
      auth:c.noIdentity ? undefined : {keys:[{key:'alice',scopes:['read','talk']},{key:'bob',scopes:['talk']}],required:!!c.required},
      approvals:c.approval ? {require:c.approval} : undefined,
      a2a:{store:sdk.createStateTaskStore(store),scopes:c.scopes,
        ...(c.fallback ? {onMessage:()=>({kind:'message',role:'agent',messageId:'here',parts:[{kind:'text',text:'local'}]})}:{})}};
    if (typeof c.tenant === 'string') {
      const id = 'key:' + createHash('sha256').update('alice').digest('hex').slice(0, 8);
      options.auth = { required: !!c.required, verify: key => key === 'alice' ?
        { id, name: 'Alice', tenant: c.tenant, scopes: ['read', 'talk'], anonymous: false } : undefined };
    }
    const federation={mcp:(c.mcp??[]).map(source), a2a:(c.a2a??[]).map(source),
      controls:{allowedOrigins:c.origins, enabled:c.switch ? enabled:c.enabled, onEvent:event=>events.push(event)}};
    if(c.action==='plan')return f.planFederation(options,federation,c.review);
    inventory=f.createFederationInventory(c.review);
    const g=await f.createFederatedGateway(options,{...federation,inventory});
    const replies=[];
    for(const req of c.requests??[])replies.push(await exchange(g,req));
    if(c.settleMs)await new Promise(resolve=>setTimeout(resolve,c.settleMs));
    return {replies,events,checks,credentials,summary:inventory.summary(),plan:inventory.plan(),snapshot:inventory.snapshot()};
  }catch{
    if(inventory){
      try{return {invalid:true,events,checks,credentials,snapshot:inventory.snapshot(),summary:inventory.summary()};}catch{}
    }
    return {invalid:true,checks,credentials};
  }
}

async function shopping(c) {
  const {createUcpGateway, ucpCatalogPlatform, UcpError} = require('@bdbrown4/agentgate/ucp');
  if(c.action === 'platform') return ucpCatalogPlatform();
  const events = [], saved = new Map();
  let deferred;
  const merchant = ctx => {
    events.push({step:ctx.operation, principal:ctx.principal, body:ctx.body, approved:ctx.approvedCheckout});
    if(c.mode === 'merchantError') throw Error('private details');
    if(c.mode === 'publicError') throw new UcpError(409, 'out_of_stock', 'Item unavailable');
    return c.outputs[ctx.operation];
  };
  const lifecycle = {create:merchant,get:merchant,update:merchant,cancel:merchant};
  const commerce = {
    authorize: ctx => {
      events.push({step:'authorize', operation:ctx.operation, platform:ctx.platform, transport:ctx.transport, id:ctx.id,
        key:ctx.idempotencyKey, bytes:ctx.rawBody.length, body:structuredClone(ctx.body), method:ctx.request.method,
        url:ctx.request.url, signature:ctx.request.headers.get('signature')});
      if (c.mode === 'tamper') ctx.body.changed = true;
      if (c.mode === 'raw') ctx.rawBody[0] ^= 1;
      return c.mode === 'deny' ? null : 'alice';
    },
    executeOnce: async (key, run) => {
      events.push({step:'journal', key});
      if(c.mode==='replay') return c.replay;
      if(c.mode==='late') {deferred=run;return c.replay;}
      const prev=saved.get(key.idempotencyKey);
      if(prev) {
        if(prev.fingerprint!==key.fingerprint) throw new UcpError(409,'conflict','Replay conflict');
        return prev.value;
      }
      const value=c.mode==='double' ? (await Promise.all([run(), run()]))[0] : await run();
      saved.set(key.idempotencyKey,{value, fingerprint:key.fingerprint});
      return value;
    },
    approveCompletion: (ctx,current) => {
      events.push({step:'consent', id:current.id, principal:ctx.principal});
      if(c.mode==='mutateTerms') current.currency='JPY';
      if(c.mode==='mutateInput') ctx.body.changed=true;
      return c.mode!=='noConsent';
    },
  };
  if(c.cart) commerce.cart=c.cart==='handoff'?{create:merchant}:c.cart==='partial'?{get:merchant,create:merchant}:lifecycle;
  if(c.checkout) commerce.checkout={...lifecycle,complete:merchant};
  if(c.order) commerce.order={get:merchant};
  if(c.omit) delete commerce[c.omit];
  let g;
  try {
    g=createUcpGateway({site:c.site??fixtureUrl, platforms:c.platforms,
      catalog:c.catalog?(q=>{events.push({step:'catalog',request:q});return c.products;}):undefined,
      commerce:(c.cart||c.checkout||c.order||c.emptyCommerce)?commerce:undefined,
      paymentHandlers:c.handlers, mcpAuth:c.auth?{keys:[{key:'fixture'}],required:true}:undefined});
  } catch { return {invalid:true}; }
  if(c.unpin) for(const p of Object.values(c.platforms)) p.ucp.version='changed';
  const replies=[];
  for(const r of c.requests??[]) replies.push(await exchange(g,r));
  if(deferred) try {await deferred();events.push({step:'unexpected'});} catch {events.push({step:'closed'});}
  return {replies,events};
}

const pm = require('@bdbrown4/agentgate/payments');
function tryAmount(c) {
  try {
    if(c.terms) return pm.termsFingerprint(c.terms);
    if(c.scopes) return [...pm.actionsFromScopes(c.scopes)].sort();
    let m = c.format ? pm.parseMoney(c.text, pm.moneyFormat(c.format.code, c.format.decimals,c.format.network))
                     : pm.assertMoney(c.amount, {maxMinor:c.cap, allowZero:c.zero});
    if(c.add) m=pm.addMoney(m,pm.assertMoney(c.add,{allowZero:true}));
    return {value:m,display:pm.formatMoney(m),terms:pm.moneyToJSON(m)};
  } catch { return {invalid:true}; }
}
async function moneyTest(c) {
  if(c.values) return c.values.map(tryAmount);
  if(c.action==='validateLimits') {
    try { new pm.SpendBudget({store,limits:c.limits}); return 'valid'; }
    catch { return 'invalid'; }
  }
  const b=new pm.SpendBudget({store,limits:c.limits,allowUnconfiguredCurrencies:c.allowOther});
  try {
    switch(c.action) {
      case 'total': return {total:await b.windowTotal(c.currency), remaining:await b.remaining(c.currency)};
      case 'reserve': return await b.reserve(c.hold);
      case 'release': case 'settle': return await b[c.action](c.id);
      default: throw Error('unknown budget operation');
    }
  } catch(e) {
    if(e instanceof pm.BudgetExceededError) return 'limited';
    if(c.action==='release'||c.action==='settle') return 'transition';
    throw e;
  }
}

async function paymentTest(c) {
  // Fail one evidence write or keep failing until reconciliation.
  let fault=c.fault;
  const state=!fault?store:new Proxy(store,{
    get(target,member){
      if(member==='add')return async (key,value,ttl)=>{
        const added=await target.add(key,value,ttl);
        if(added && fault==='budget-index' && key.startsWith('payments:budget:live:')){
          fault=undefined;
          throw Error('injected record failure');
        }
        return added;
      };
      if(member!=='set'){
        const value=Reflect.get(target,member);
        return typeof value==='function'?value.bind(target):value;
      }
      return async (key,value,ttl)=>{
        const point=key.startsWith('payments:engine:outcome:')?'outcome':
          key.startsWith('payments:engine:terms:')?(value.providerReference?'reference':'terms'):'';
        if(point && point===fault){
          if(!c.persistFault)fault=undefined;
          if(c.afterWrite)await target.set(key,value,ttl);
          throw Error('injected record failure');
        }
        await target.set(key,value,ttl);
      };
    },
  });
  const sandbox=new pm.SandboxMethod({behaviors:c.behaviors});
  if(c.evidence)sandbox.status=async()=>c.evidence;
  const policy=c.rule?new sdk.ToolPolicy([c.rule]):undefined;
  const gate=c.approvals?new sdk.ApprovalGate({store,url:id=>fixtureUrl+'/consent/'+id}):undefined;
  const budget=new pm.SpendBudget({store:state,limits:c.limits});
  const receipts=c.archive?{get:async id=>id===c.archive.operationId?c.archive:undefined,save:async()=>{}}:undefined;
  const engine=new pm.PaymentsEngine({store:state,journal:new sdk.OperationJournal({store}),host:{methods:[sandbox],receipts},budget,policy,approvals:gate});
  const user=name=>({...principal(name),scopes:name==='viewer'?['payments:read']:name==='buyer'?['payments:pay']:['payments:read','payments:pay']});
  const g=sdk.createAgentGateway({site:{url:fixtureUrl,name:'Merchant'},basePath:'/api',state:store,rateLimit:false,
    auth:{verify:key=>['viewer','buyer','alice','bob'].includes(key)?user(key):undefined},mcp:{tools:[]}});
  pm.mountPayments(g,{engine,merchant:'Café 🥐',price:pm.catalogPrice({'茶':pm.money(125,pm.moneyFormat('USD',2))},'v7')});
  let approvalId,operationId;
  const steps=[];
  for (const s of c.steps) {
    switch(s.action) {
      case 'pay': {
        let outcome;
        try{outcome=await engine.pay({...s.input,principal:user(s.caller)});}
        catch(err){
          if(err.message!=='injected record failure') throw err;
          steps.push('storage-error');
          break;
        }
        operationId=outcome.operationId??outcome.receipt?.operationId??operationId;
        approvalId=outcome.approvalId??approvalId;
        steps.push(outcome);
        break;
      }
      case 'decide':steps.push((await gate.decide(approvalId,s.decision,user('reviewer')))?.status);break;
      case 'reconcile':fault=undefined;steps.push(await engine.reconcile(s.id??operationId));break;
      case 'http':{
        const {status,body}=await exchange(g,s);
        steps.push({status,body:JSON.parse(body)});break;
      }
      default:throw Error('unsupported step');
    }
  }
  return {steps,dispatches:sandbox.dispatches,captures:sandbox.captures,total:await budget.windowTotal('USD')};
}

async function acpTest(c) {
  const sandbox = new pm.SandboxMethod({behaviors: c.behaviors});
  const gate = c.approvals ? new sdk.ApprovalGate({store,url:id=>fixtureUrl+'/consent/'+id}) : undefined;
  const engine = new pm.PaymentsEngine({store,journal:new sdk.OperationJournal({store}),host:{methods:[sandbox]},approvals:gate});
  const g = sdk.createAgentGateway({site:{url:fixtureUrl,name:'Merchant'},basePath:'/api',state:store,rateLimit:false,
    auth:{required:true,verify:key=>['alice','bob','viewer','denied'].includes(key) ? {
      ...principal(key==='bob'?'bob':'alice'),scopes:key==='viewer'?['payments:read']:key==='denied'?[]:['payments:pay']
    } : undefined},mcp:{tools:[]}});
  const usd = pm.moneyFormat('USD',2);
  const merchant = pm.sandboxAcpMerchant({name:'Local shop',catalog:{
    tea:{name:'Tea',price:pm.money(125,usd)},bread:{name:'Bread',price:pm.money(460,usd)}},
    shipping:pm.money(100,usd),tokenSecret:'test-only',signCheckout:t=>'test-'+t.id+'-'+t.revision});
  pm.mountAcp(g,{engine,store,merchant,method:()=> 'sandbox',now:()=>c.clock});
  const token = merchant.issueToken(c.tokenOwner??'alice',c.tokenSession);
  const request = {...c,body:c.body?.replace('TEST_TOKEN',token)};
  const answer = await exchange(g,request);
  if(c.repeat) answer.repeated=await exchange(g,request);
  if(JSON.stringify(answer).includes(token)) throw Error('payment token in response');
  return {...answer,dispatches:sandbox.dispatches.length,captures:sandbox.captures};
}

async function ap2Test(c) {
  try {
    if (c.action === 'read') return pm.readCheckoutTotal(c.value);
    if (c.action === 'payload') return pm.checkoutPayload(c.value);
    const provider = c.provider ? {
      name:'fixture', supports:{modes:c.providerModes??['direct','delegated'], algorithms:['ES256','EdDSA','RS256']},
      async verifyPaymentMandate(input) {
        return c.provider === 'yes' && input.payee.id===c.merchant.id && input.checkoutHash === input.mandate.transaction_id ?
          {ok:true,reference:'approved'}:{ok:false,error:'denied'};
      }
    } : undefined;
    const ap2 = new pm.Ap2Verifier({
      merchant:c.merchant,trustedMerchantKeys:c.merchantKeys,trustedCheckoutKeys:c.checkoutKeys,trustedPaymentKeys:c.paymentKeys,receiptKey:c.receiptKey,
      now:()=>c.clock,clockSkewSeconds:0,credentialProvider:provider,
    });
    switch(c.action) {
      case 'checkout':return await ap2.verifyCheckoutMandate(c.value,c.options);
      case 'payment':return await ap2.verifyPaymentMandate(c.value,c.options);
      case 'issue':return ap2.issueReceipt(c.kind,c.value);
      case 'receipt':return ap2.verifyReceipt(c.value,c.options);
      case 'engine': {
        const sandbox=new pm.SandboxMethod();
        const engine=new pm.PaymentsEngine({store,journal:new sdk.OperationJournal({store}),host:{methods:[sandbox]},ap2});
        const out=await engine.pay({...c.value,principal:principal('owner')});
        return {result:out.result,captures:sandbox.captures};
      }
      default: throw Error('unknown scenario');
    }
  } catch (err) { return {refused:true,code:err.code??'invalid'}; }
}

async function mppTest(c) {
  let deliveries=0, verifies=0;
  const sandbox = new pm.SandboxMppMethod('local-sandbox-only');
  const method={
    capabilities:()=>sandbox.capabilities(),
    verify:(input)=>{ verifies++;return sandbox.verify(input); }
  };
  const m = new pm.Mpp({store,methods:[method],defaultMethod:'sandbox',realm:'review.example',challengeKey:'fixture-mpp-key',
    leaseSeconds:c.lease??30,...(c.clock!=null ? {now:()=>c.clock}:{})});
  try {
    const v=c.value;
    switch(c.action) {
      case 'constants':return [pm.MPP_DRAFT,pm.MPP_MCP_BINDING,sandbox.capabilities()];
      case 'parse':return pm.parseChallenge(v);
      case 'decode':return pm.decodeCredential(v);
      case 'serialize':return pm.serializeChallenge(v);
      case 'issue':return m.issue(v,c.options);
      case 'authorize':return pm.encodeCredential({challenge:v,payload:sandbox.issue(pm.parseChallenge(v).id)});
      case 'verify':return await m.verify(v,{request:c.request,method:c.paymentMethod});
      case 'renew':return await m.renew(v);
      case 'record':return await m.record(v,c.delivered);
      case 'fail':return await m.fail(v,Error('private'),c.state);
      case 'outcome':return await m.outcome(v);
      case 'http':break;
      default:throw Error('bad fixture');
    }
    const g=sdk.createAgentGateway({site:{name:'Pay',url:fixtureUrl},basePath:'/api',rateLimit:false,state:store,
      ...(c.auth?{auth:{keys:[{key:'alice'},{key:'bob'}]}}:{})});
    const deliver=async ctx=>{
      ++deliveries;
      if(c.delay) await new Promise(r=>setTimeout(r,c.delay));
      if(c.failure) throw Error('private provider error');
      return {source:'report',id:ctx.fulfillmentId};
    }
    pm.mountMpp(g,{mpp:m,store,path:'/report',method:c.verb??'GET',auth:!!c.auth,
      price:pm.money(175,pm.moneyFormat('USD',2)),description:'Daily "index"',
      ...(c.custom?{request:()=>({edition:c.custom})}:{}),
      onDeliveryFailure:()=>{if(c.failure==='throws')throw Error('secret');return c.failure??'failed'},
      deliver:async(_,ctx)=>new Response(JSON.stringify(await deliver(ctx)),{status:201,headers:{'x-report':'ready','content-type':'application/json'}}),
      mcpTool:{name:'paid_report',inputSchema:{type:'object'},deliver:async(args,ctx)=>({data:{...await deliver(ctx),arg:args.q}})}
    });
    const response=await exchange(g,c);
    return {...response,deliveries,verifies};
  } catch(e) { return {refused:true,code:e.code??'invalid'}; }
}

function schema(c) {
  return c.rows.map(([contract,value,strictFormats]) => {
    try { return sdk.validateJsonSchema(contract,value,'$', { strictFormats }) === null; }
    catch { return 'threw'; }
  });
}

async function lifecycle(c) {
  const trace = [];
  let g;
  const record = (step, args) => trace.push([step, structuredClone(args)]);
  const { action, schema, input, reply, parser, hidden } = c;
  const inputSchema = parser ? {
    '~standard': { vendor: 'fixture', version: 1, async validate(args) {
      record('parse', args);
      if (action === 'reject') return { issues: [{ path: [{ key: 'qty' }], message: 'invalid' }] };
      if (action === 'fault') throw Error('private diagnostic');
      if (action === 'retire') g.registry.tools.unregister('fold');
      return { value: { count: Number(args.qty) } };
    } },
  } : input;
  const tool = {
    name: 'fold', description: 'Price it.', inputSchema, outputSchema: schema,
    ...(hidden ? { scopes: ['read'] } : { public: true }),
    async handler(args, ctx) {
      record('run', { args, mark: ctx.meta?.mark });
      if (action === 'fail') throw Error('private diagnostic');
      return reply;
    },
  };
  try {
    g = sdk.createAgentGateway({
      site: { name: 'Tools', url: fixtureUrl },
      auth: { keys: [{ key: 'trusted', scopes: ['read'] }] }, rateLimit: false,
      mcp: { tools: [tool], jsonSchema: () => input },
      hooks: {
        beforeToolCall(ctx) {
          record('before', ctx.args);
          if (action === 'block') throw Error('private diagnostic');
          if (action === 'remove') g.registry.tools.unregister('fold');
          if (action === 'early') return reply;
        },
        afterToolCall(ctx, data) {
          record('after', ctx.args);
          if (action === 'error') throw Error('private diagnostic');
          if (action === 'replace') return c.replacement;
        },
      },
      ...(c.custom && { validator(schema, value) {
        record('validate', schema);
        return c.custom === 'reject' ? 'declined' : sdk.validateJsonSchema(schema, value);
      } }),
    });
  } catch { return { declared: false }; }
  return { declared: true, response: await exchange(g, c.request), trace };
}

async function hostView(c) {
  if (c.constants) return {
    mandates: pm.AP2_VERSIONS,
    paths: require('@bdbrown4/agentgate/traffic').documentPaths, schema: sdk.SERVER_CARD_SCHEMA_URL,
    media: [sdk.MCP_SERVER_CARD_TYPE, sdk.A2A_AGENT_CARD_TYPE, sdk.AI_CATALOG_TYPE],
  };
  const noop = () => { throw new Error("Discovery should never invoke the handler"); };
  const gate = sdk.createAgentGateway({
    site: { url: fixtureUrl, name: 'Host' }, basePath: '/api', rateLimit: false,
    auth: { keys: c.keys, required: c.required },
    mcp: { serverCardUrl: c.card, serverInfo: { name: 'Host', version: '1.0.0' },
      tools: [
        { name: 'price', inputSchema: { type: 'object' }, handler: noop, public: true },
        { name: 'reserve', inputSchema: { type: 'object' }, handler: noop, scopes: ['read','edit'] },
      ],
      resources: [{ name: 'Menu', uri: 'shop://menu', scopes: ['read'], read: noop }],
      prompts: [{ name: 'browse', scopes: ['read'], get: noop }],
    },
  });
  if (c.path) return exchange(gate,c);
  const auth = await gate.requireAuth(new Request(fixtureUrl + '/host', { headers: c.headers }));
  if (auth.response) return { status: auth.response.status, challenge: auth.response.headers.get('www-authenticate') };
  const p = auth.principal;
  const decide = n => gate.decideToolCall(p, gate.registry.tools.get(n));
  const reserve = decide('reserve');
  return { id: p.anonymous ? 'guest' : p.id, name:p.name, scopes:p.scopes, anonymous:p.anonymous,
    allow:reserve.allowed, reason:reserve.reason ?? null, requiredScopes:reserve.requiredScopes ?? [],
    visible:gate.visibleTools(p).map(t=>t.name), price:decide('price').allowed,
    resource:gate.canRead(p,gate.registry.resources.get('shop://menu')),
    prompt:gate.canRead(p,gate.registry.prompts.get('browse')),
    unknown:!!gate.registry.tools.get('missing') || !!gate.registry.prompts.get('missing'),
    card:sdk.mcpServerCardUrl(gate) };
}

// Stall a selected phase until the actual MCP response has been observed.
// An application callback may ignore abort, so the latch ignores it too.
async function cancellation(c) {
  const latch = () => {
    let resolve;
    return { promise: new Promise(done => { resolve = done; }), resolve };
  };
  const allEntered = latch(), release = latch(), trace = [];
  let remaining = c.calls.length, timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Stalled cancellation fixture ' + c.phase)), 5000);
  });
  const step = async stage => {
    trace.push(stage);
    if (c.phase !== stage) return;
    if (!--remaining) allEntered.resolve();
    await release.promise;
  };
  const mcpAnalytics = sdk.createMcpAnalytics();
  const g = sdk.createAgentGateway({
    mcpAnalytics, site: { name: 'Deadline', url: fixtureUrl }, state: store, rateLimit: false,
    auth: { keys: [{key: 'alice'}, {key: 'bob'}] },
    approvals: c.phase !== 'approval' ? undefined : {
      path: '/review', csrfSecret: 'fixture-only', require: ['fold'],
      channels: [{name:'fixture', deliver:async () => { await step('approval'); }}],
    },
    mcp: { tools: [{
      name: 'fold', public: true, timeoutMs:c.timeout,
      inputSchema: { '~standard': { vendor:'fixture', version:1,
        async validate(args) { await step('parse'); return {value:args}; } } },
      async handler() { await step('run'); return {content:[{type:'text', text:'done'}]}; },
    }] },
    hooks: { beforeToolCall: () => step('before'), afterToolCall: () => step('after') },
  });
  const calls = c.calls.map(r => exchange(g,r));
  try {
    await Promise.race([guard,allEntered.promise]);
    const ack = c.cancel ? (await exchange(g, c.cancel)).status : 0;
    if (c.delay) await new Promise(resolve=>setTimeout(resolve,c.delay));
    if (c.wait) await Promise.race([guard,calls[0]]);
    release.resolve();
    const replies = await Promise.race([guard,Promise.all(calls)]);
    await new Promise(resolve=>setImmediate(resolve));
    return {ack,replies,trace,counts:mcpAnalytics.snapshot()};
  } finally {
    release.resolve();
    clearTimeout(timer);
  }
}

async function command(call) {
  const {op, key='', value, expected} = call;
  const ttl = call.ttlMs != null ? call.ttlMs / 1000 : undefined;
  switch (op) {
    case 'journal': return journal(call);
    case 'transaction': return transaction(require, store, call);
    case 'contract': return readOnly(require('@bdbrown4/agentgate/testing'), call);
    case 'policy': return policy(call);
    case 'approval': return approval(call);
    case 'rate': return rate(call);
    case 'auth': return auth(call);
    case 'oauth': return oauth(call);
    case 'tasks': return tasks(call);
    case 'markup': return markup(call);
    case 'links': return links(call);
    case 'traffic': return traffic(call);
    case 'guides': return guides(call);
    case 'openapi': return openapi(call);
    case 'plugin': return plugins(call);
    case 'routing': return routing(call);
    case 'governance': return governance(call);
    case 'federation': return federation(call);
    case 'ucp': return shopping(call);
    case 'money': return moneyTest(call);
    case 'payments': return paymentTest(call);
    case 'acp': return acpTest(call);
    case 'ap2': return ap2Test(call);
    case 'mpp': return mppTest(call);
    case 'schema': return schema(call);
    case 'lifecycle': return lifecycle(call);
    case 'host': return hostView(call);
    case 'cancel': return cancellation(call);
    case 'open': return open(call.store, call.namespace);
    case 'race': return Promise.all(Array.from({length: call.count}, () => command(call.request)));
    case 'get': case 'take': case 'delete': case 'list': return store[op](key);
    case 'set': case 'add': return store[op](key, value, ttl);
    case 'compare': return store.compareAndSet(key,expected,value,ttl);
    case 'incr': return store.incr(key,ttl);
    case 'clear': return store.clear();
    default: throw Error('Unknown command');
  }
}
try {
  for await (const line of createInterface({input:process.stdin, terminal:false})) {
    try {
      console.log(JSON.stringify({result: await command(JSON.parse(line)) ?? null}));
    } catch (error) {
      console.error(error);
      console.log(JSON.stringify({error:error.name}));
    }
  }
} finally {
  await close?.();
}
