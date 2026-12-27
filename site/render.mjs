import { Marked } from 'marked';
import hljs from 'highlight.js/lib/common';
import { base, build, git, pkg, url, esc, icon, copy, header, footer, version } from './ui.mjs';
const textOnly=html=>html.replace(/<[^>]+>/g,'').replaceAll('&amp;','&').replaceAll('&#39;',"'").replaceAll('&quot;','"').replaceAll('&lt;','<').replaceAll('&gt;','>');
const idFor=s=>s.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu,'').replace(/\s+/g,'-')||'section';

export function codeBlock(text,lang='ts',label=''){
  const language=lang.toLowerCase().split(/\s/)[0];
  const highlighted=hljs.getLanguage(language)?hljs.highlight(text,{language,ignoreIllegals:true}).value:esc(text);
  const name=label||({ts:'TypeScript',typescript:'TypeScript',js:'JavaScript',json:'JSON',sh:'Terminal',bash:'Terminal',shell:'Terminal',html:'HTML'})[language]||language||'Code';
  return `<div class="snippet"><div class="snippet-top">${icon(name==='Terminal'?'terminal':'code-xml',15)}${esc(name)}${copy()}</div><pre tabindex="0"><code>${highlighted}</code></pre></div>`;
}
export function markdown(source){
  const toc=[], ids=new Set();
  const md=new Marked({gfm:true,renderer:{
    heading({tokens,depth}) {
      const html=this.parser.parseInline(tokens);
      const title=textOnly(html);
      let slug=idFor(title), id=slug, count=0;
      while(ids.has(id)) id=slug+'-'+(++count);
      ids.add(id);
      if(depth===2||depth===3) toc.push({title,id,depth});
      return `<h${depth} id="${id}">${html}${depth===1?'':` <a class="anchor" href="#${id}" aria-label="Link to ${esc(title)}">#</a>`}</h${depth}>`;
    },
    link({href,tokens,title}){
      const label=this.parser.parseInline(tokens);
      if(!/^(https?:|mailto:|#|\/)/.test(href))return label;
      return `<a href="${esc(href.startsWith(pkg.homepage)?base+href.slice(pkg.homepage.length):href)}"${title?' title="'+esc(title)+'"':''}>${label}</a>`;
    },
    html({text}){return /^<br\s*\/?>$/i.test(text)?'<br>':esc(text)},
    code({text,lang}){return codeBlock(text,lang||'')},
    table(){return false}
  }});
  const html=md.parse(source).replaceAll('<table>','<div class="table-scroll" tabindex="0"><table>').replaceAll('</table>','</table></div>');
  return {toc,html};
}
export function documentPage(p,all,extras=''){
  const current=p.archived||version;
  const isRef=!!p.module||p.path==='reference/';
  const navPages=all.filter(a=>a.archived===p.archived&&a.sidebar!==false&&a.group!=='Playground'&&a.path&&((a.group==='API reference')===isRef));
  const groups=Map.groupBy(navPages,a=>a.group);
  const active=p.symbol?navPages.find(a=>a.module===p.module):p;
  const prev=navPages[navPages.indexOf(active)-1], next=navPages[navPages.indexOf(active)+1];
  const sidebar=[...groups].map(([group,items])=>`<section><h2>${esc(group)}</h2>${items.map(item=>`<a href="${base+item.path}" ${item===active?'aria-current="page"':''}>${esc(item.path==='docs/'?'Overview':item.title)}</a>`).join('')}</section>`).join('');
  const choices=[undefined,...new Set(all.map(a=>a.archived).filter(Boolean))].map(v=>{
    const target=p.archived===v?p:all.find(a=>p.source&&a.source===p.source&&a.archived===v)??all.find(a=>a.path===(v?'v/'+v+'/':'docs/'));
    return `<option value="${base+target.path}" ${p.archived===v?'selected':''}>${v?'v'+v:esc(build.label)}</option>`
  });
  const {html,toc}=markdown(p.markdown);
  p.headings=toc.map(h=>h.title);
  const edit=p.source&&!p.archived?`<a href="${git}/blob/main/${p.source}">${icon('file-text',15)} View source</a>`:'';
  const utilities=`<div class="utilities">
    <button type="button" data-markdown="${base+p.path}index.md">${icon('copy',15)} Copy page</button>
    <a href="${base+p.path}index.md">${icon('file-code',15)} Markdown</a>${edit}</div>`;
  const help=p.archived?`<aside class="archived">Archived guides from <b>v${current}</b>. <a href="${base}docs/">Read the current documentation</a></aside>`:
    build.released?'':`<aside class="archived">These guides include <b>unreleased changes</b> for TypeScript ${version}.${build.previous?` <a href="${base}v/${build.previous}/">Read v${build.previous} guides</a>`:''}</aside>`;
  const showToc=toc.length<=22?toc:toc.filter(h=>h.depth===2);
  const nextLink=(page,back)=>page?`<a href="${base+page.path}"><small>${back?'Previous':'Next'}</small>${esc(page.title)} ${icon(back?'arrow-left':'arrow-right',15)}</a>`:'<span></span>';
  const crumb=isRef?['reference/','API reference']:p.group==='Examples'?['examples/','Examples']:['docs/','Docs'];
  const section=p.group==='Examples'&&p.path!=='examples/'?p.title:
    p.module?'Entry points':p.group===crumb[1]?'Overview':p.group;
  return `<div class="docs">
  <button type="button" class="side-btn" aria-expanded="false" aria-controls="sidebar">${icon('panel-left',17)} Browse ${isRef?'API reference':'guides'} ${icon('chevron-down',14)}</button>
  <aside id="sidebar" class="sidebar" aria-label="Documentation chapters">
  <label class="version">${icon('layers',16)}<select aria-label="Documentation version">${choices.join('')}</select>${icon('chevron-down',15)}</label>
  <nav>${sidebar}</nav>
  <a class="cross" href="${base}${isRef?'docs/':'reference/'}">${isRef?'Read the guides':'API reference'} ${icon('arrow-right',15)}</a></aside>
  <main id="main" class="reading">
  ${help}<div class="breadcrumb"><a href="${base+crumb[0]}">${crumb[1]}</a> ${icon('chevron-right',14)}
  ${p.symbol?`<a href="${base+active.path}">${esc(active.title)}</a>`:esc(section)}
  ${p.maturity?`<span class="status" data-status="${p.maturity}">${esc(p.maturity)}</span>`:''}</div>
  <div class="mobile-tools">${utilities}${showToc.length?`<details><summary>On this page</summary>${showToc.map(h=>`<a href="#${h.id}">${esc(h.title)}</a>`).join('')}</details>`:''}</div>
  <article class="prose">${extras?html.replace(/<\/h1>/,'</h1>'+extras):html}</article>
  ${p.symbol?`<div class="bottom-link"><a href="${base+active.path}">${icon('arrow-left',16)} Browse ${esc(active.title)}</a></div>`:`<nav class="turn">${nextLink(prev,true)}${nextLink(next,false)}</nav>`}
  </main>
  <aside class="right">${utilities}${showToc.length?`<h2>On this page</h2><nav>${showToc.map(h=>`<a href="#${h.id}" class="level-${h.depth}">${esc(h.title)}</a>`).join('')}</nav>`:''}</aside>
  </div>`;
}
export function layout(p,body) {
  const play=p.path==='playground/',canonical=url(p.path),title=p.path?esc(p.title)+' · AgentGate':'AgentGate · Open-source gateway for AI agents';
  const counts=!p.archived && p.path!=='doctor/' && p.path!=='404.html';
  const json={'@context':'https://schema.org','@type':p.path?'TechArticle':'SoftwareSourceCode',name:p.title,headline:p.title,url:canonical,description:p.description,version:p.archived||version,inLanguage:'en',
    ...(p.path?{isPartOf:{'@type':'WebSite',name:'AgentGate',url:url('')}}:{codeRepository:git,programmingLanguage:['TypeScript','Python','C#','Go','Rust'],license:git+'/blob/main/LICENSE'})};
  return `<!doctype html>
<html lang="en" data-root="${base}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><meta name="description" content="${esc(p.description)}">
<meta name="color-scheme" content="light dark">
<meta property="og:image" content="${url('assets/share.png')}">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="AgentGate connects tools written in TypeScript, Python, .NET, Go and Rust to MCP, WebMCP and A2A.">
<meta name="twitter:card" content="summary_large_image">
${p.archived?'<meta name="robots" content="noindex,follow">':''}
<meta property="og:title" content="${title}"><meta property="og:description" content="${esc(p.description)}"><meta property="og:url" content="${canonical}"><meta property="og:type" content="website">
<link rel="icon" href="${base}assets/icon.svg" type="image/svg+xml">
<link rel="canonical" href="${canonical}">
<link rel="alternate" type="text/markdown" href="${canonical}index.md">
<link rel="ai-catalog" href="${url('.well-known/ai-catalog.json')}">
<link rel="llms-txt" href="${url('llms.txt')}"><link rel="service-doc" type="text/markdown" href="${url('agents.md')}">
<link rel="preload" href="${base}assets/geist.woff2" as="font" type="font/woff2" crossorigin>
<script>try{document.documentElement.dataset.theme=localStorage.getItem('agentgate-theme')==='dark'?'dark':'light'}catch{}</script>
<link rel="stylesheet" href="${base}assets/site.css">
${counts?`<script type="module" src="${base}assets/counts.js"></script>`:''}
${p.path==='doctor/'?`<link rel="stylesheet" href="${base}assets/doctor.css"><script type="module" src="${base}assets/doctor.js"></script>`:''}
${play?`<link rel="stylesheet" href="${base}assets/playground.css"><script type="module" src="${base}assets/playground.js"></script>`:''}
<script type="application/ld+json">${JSON.stringify(json).replaceAll('<','\\u003c')}</script>
<script type="module" src="${base}assets/site.js"></script>
<script type="module" src="${base}webmcp.js"></script>
</head><body>${header(p)}${body}${footer(counts)}<div role="status" id="toast"></div></body></html>`;
}
