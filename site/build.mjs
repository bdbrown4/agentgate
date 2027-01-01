import { readFileSync, writeFileSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { content, resolveLinks } from './content.mjs';
import { landing, doctorPanel } from './landing.mjs';
import { documentPage, layout } from './render.mjs';
import { base, build, pkg, version, root, url, esc, glyph, overview } from './ui.mjs';

const directory=fileURLToPath(new URL('.',import.meta.url)), out=resolve(directory,'out');
const pages=content();
const remoteCatalog=readFileSync(join(root,'demo/hosted/origin.txt'),'utf8').trim();
if(out!==resolve(root,'site','out')) throw Error('Unexpected output path');
rmSync(out,{force:true,recursive:true});
function emit(name,value){
  const file=join(out,name);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
}
const assets=join(out,'assets');
cpSync(join(directory,'assets'),assets,{recursive:true});
cpSync(join(directory,'webmcp.js'),join(out,'webmcp.js'));
const licenses=[];
for(const font of ['geist','geist-mono']){
  const dir=join(directory,'node_modules/@fontsource-variable',font);
  cpSync(join(dir,'files/'+font+'-latin-wght-normal.woff2'),join(assets,font+'.woff2'));
  licenses.push(font+'\n'+readFileSync(join(dir,'LICENSE'),'utf8'));
}
licenses.push('Lucide icons\n'+readFileSync(join(directory,'node_modules/lucide-static/LICENSE'),'utf8'));
emit('credits.txt',licenses.join('\n\n'));
emit('assets/icon.svg',`<svg viewBox="0 0 42 42" xmlns="http://www.w3.org/2000/svg" fill="#f55119">${glyph}</svg>`);
emit('.nojekyll','');

const latest=pages.filter(p=>!p.archived);
const status = build.released ? 'These guides cover v'+version+'.' :
  'These guides include unreleased changes'+build.scope+'.';
function markdown(page){
  const body = page.markdown.trim();
  if (build.released || page.archived) return body;
  return body.replace(/^# .+/, heading => heading + '\n\n> '+status);
}
const search=[], seen=new Set();
const compact=s=>s.replace(/```[\s\S]*?```/g,' ').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/[`#|*>~]/g,' ').replace(/\s+/g,' ').trim();
for(const p of pages){
  if(seen.has(p.path.toLowerCase()))throw Error('Duplicate output '+p.path);
  seen.add(p.path.toLowerCase());
  resolveLinks(p,pages);
  const body=p.html?`<main id="main" class="playground">${p.html}</main>`:p.path?documentPage(p,pages,p.path==='doctor/'?doctorPanel:''):landing();
  emit(p.path+'index.html',layout(p,body));
  emit(p.path+'index.md',markdown(p)+'\n');
  if(!p.archived)search.push({path:p.path,title:p.title,description:p.description,group:p.group,kind:p.kind,
    keywords:[...new Set([p.module,p.keywords,p.signature,...(p.headings??[]),compact(p.markdown)]
      .filter(Boolean).join(' ').toLowerCase().match(/[a-z0-9_.$-]{3,64}/g))].join(' ')});
}
const api=latest.filter(p=>p.group==='API reference');
emit('search.json',search);
emit('api.json',{package:pkg.name,version,release:build.typescriptReleased,sourceRef:build.ref,entries:api.filter(p=>p.module).map(p=>({
  module:p.module,symbol:p.symbol,kind:p.kind,maturity:p.maturity,description:p.description,
  signature:p.signature,url:url(p.path),markdown:url(p.path+'index.md'),source:p.sourceUrl}))});
const index=latest.filter(p=>!p.symbol).map(p=>' - ['+p.title+']('+url(p.path+'index.md')+') — '+p.description).join('\n');
const intro=`# AgentGate · ${build.label}

> ${overview}

${status} Start with “Choose your language” below. Each SDK has a native gateway and Doctor. The Python, .NET, Go and Rust packages are versioned independently of TypeScript. This site hosts static documentation. The demo and playground run in the browser. Do not send RPC requests to this GitHub Pages origin.

## Documentation

${index}

## Resources

- [Mentor Kitchen Supply storefront demo](${url('demo/')})
- [Read-only MCP catalog for external clients](${remoteCatalog}/mcp)
- [Sample catalog and checkout requirements](${url('demo/catalog.md')})
- [All current documentation](${url('llms-full.txt')})
- [TypeScript API reference](${url('api.json')})
- [Guide for coding assistants](${url('agents.md')})
`;
emit('llms.txt',intro);
emit('llms-full.txt',intro+'\n'+latest.map(p=>'\n---\n\nSource: '+url(p.path+'index.md')+'\n\n'+markdown(p)).join('\n'));
emit('agents.md',`# Using AgentGate documentation

Start with the [documentation index](${url('llms.txt')}) and [choose a language](${url('docs/languages/index.md')}). Each HTML article has an index.md alternate. ${status} The TypeScript API reference covers ${version}. The Python, .NET, Go and Rust SDKs have their own versions.

Choose an integration using the [protocol adoption policy](${url('docs/protocol-adoption/index.md')}) and [tested revisions](${url('docs/compatibility/index.md')}).

- For an embedded gateway, follow the [TypeScript quickstart](${url('docs/quickstart/index.md')}), [permissions](${url('docs/permissions/index.md')}) and [configuration](${url('docs/config-reference/index.md')}). The [API signatures](${url('api.json')}) cover npm exports.
- For [Python](${url('docs/native-python/index.md')}), [.NET](${url('docs/native-dotnet/index.md')}), [Go](${url('docs/native-go/index.md')}) and [Rust](${url('docs/native-rust/index.md')}), use the independent public gateways and [compare the APIs](${url('docs/language-reference/index.md')}). A [separate private service](${url('docs/connect/index.md')}) is optional. Keep its service token separate from caller credentials.
- To evaluate ranked search results, run [search quality](${url('docs/search-quality/index.md')}) on a reviewed capture. Query text and results stay out of the report.
- For inspection, use [Node Doctor](${url('doctor/index.md')}) or [native Doctor](${url('docs/native-doctor/index.md')}). Website checks never call business tools. Only start a trusted local executable. Functional cases require explicit authorization.

For a production example, [follow a $20 bakery quote](${url('docs/rustbelt-bakehouse/index.md')}).

- [Compare one operation over MCP, WebMCP and A2A](${url('docs/contract-testing/index.md')}) in an isolated fixture. Check business state independently of the reply.
- [Coordinate retries across checkout paths](${url('docs/transactions/index.md')}) with a shared claim, durable storage and provider lookup. Recheck authorization on every attempt.
- [Count MCP operations](${url('docs/mcp-analytics/index.md')}) in the application. A tool listing does not establish a successful call or identify a shopper.

In a WebMCP browser, search_agentgate_docs returns matching articles and read_agentgate_doc reads one by path. Both tools are read-only.

Try the [Mentor Kitchen Supply storefront demo](${url('demo/')}), read its [sample catalog and checkout requirements](${url('demo/catalog.md')}) or use the [playground](${url('playground/')}). Both examples run inside the browser. GitHub Pages serves static files only.

Connect a client to the [separately hosted catalog](${remoteCatalog}/mcp) with Streamable HTTP. It offers three read-only tools and no checkout.
`);
const catalog={specVersion:'0.9',host:{displayName:'AgentGate documentation',identifier:url(''),documentationUrl:url('docs/')},
  entries:[['index','text/plain','llms.txt','Documentation index'],['guidance','text/markdown','agents.md','Integration instructions'],
    ['exports','application/json','api.json','TypeScript API reference with signatures'],['webmcp','text/javascript','webmcp.js','Browser tools to search and read documentation']]
    .map(([id,type,path,description])=>({identifier:'urn:air:bdbrown4.github.io:agentgate:'+id,type,url:url(path),description}))};
emit('.well-known/ai-catalog.json',catalog);
emit('sitemap.xml','<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+latest.map(p=>'<url><loc>'+esc(url(p.path))+'</loc></url>').join('\n')+'\n</urlset>');
// The showcase build generates a static catalog and links to the in-browser console.
const demo=join(root,'demo/showcase/pages/out');
cpSync(demo,join(out,'demo'),{recursive:true});
for(const file of ['index.html','checkout.html','console.html']){
  const source=readFileSync(join(demo,file),'utf8')
    .replace('<body>',`<body><div style="background:#152422;color:#fff;padding:9px 4%;font:14px/1.5 system-ui"><a href="${base}" style="color:#fff;font-weight:650;margin-right:16px">← AgentGate</a> Browser demo · Sample data and simulated checkout</div>`);
  emit('demo/'+file,source);
}
for(const [old,target] of Object.entries({'console.html':'demo/console.html','checkout.html':'demo/checkout.html','console/index.html':'demo/console.html','checkout/index.html':'demo/checkout.html','agents/index.html':'docs/'})){
  emit(old,`<!doctype html><html lang="en"><meta charset="utf-8"><title>AgentGate</title><link rel="canonical" href="${url(target)}"><script>location.replace('${base+target}'+location.search+location.hash)</script><a href="${base+target}">Continue to AgentGate</a></html>`);
}
emit('404.html',layout({path:'404.html',title:'Page not found',description:'Find AgentGate documentation.'},
  `<main id="main" class="wrap missing"><h1>Page not found</h1><a class="link" href="${base}docs/">Browse the documentation →</a></main>`).replace(/<link rel="alternate"[^>]*>/,''));
console.log('Generated',latest.length,'current pages,',api.filter(p=>p.symbol).length,'symbols,',pages.length-latest.length,'archived articles and the browser demo.');
