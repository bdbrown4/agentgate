import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { build, root, git, version, pkg, url, overview } from './ui.mjs';
import { guidePages } from './guides.mjs';
import { referencePages } from './reference.mjs';
import { playground } from './playground.mjs';

const list = [
  ['Getting started',
    ['config-reference','Configuration','Configure the gateway, routes, defaults and individual protocol surfaces.'],
    ['native-configuration','Gateway settings','Compare gateway options in five languages, including access defaults, address settings, shared stores and callbacks.'],
    ['native-cli','CLI and portable projects','Use one JSON starter with all five CLIs. Check policies, exercise a local tool and serve a test catalog.'],
    ['language-reference','SDKs side by side','Compare APIs, import paths and framework conventions across any two SDKs or all five languages.']],
  ['Frameworks',
    ['native-python','Python and ASGI','Run the Python gateway with Uvicorn, send a two-loaf MCP quote and inspect the endpoint with Python Doctor.'],
    ['native-dotnet','.NET and ASP.NET Core','Map an AgentGateway in C#, call a local MCP tool and verify the response with the .NET SDK.'],
    ['native-go','Go and net/http','Register a Go handler, serve it with net/http and check a real local quote.'],
    ['native-rust','Rust and Axum','Serve an MCP tool with a native Axum router on Tokio. Run Rust Doctor against it.']],
  ['Protocols',
    ['native-protocols','Trace a live quote','Follow a price request through MCP, WebMCP and A2A. Compare anonymous and scoped responses, progress events and sessions.'],
    ['protocol-adoption','Protocol adoption policy','Compare MCP, A2A, WebMCP, AI Catalog and commerce integrations. See the evidence behind each classification and how to propose a protocol.'],
    ['a2a-reply','A2A reply formats','Respond with text, structured data or both based on client preferences.'],
    ['federation','Federation','Publish selected tools and skills from external MCP and A2A services.'],
    ['guides','Discovery links','Announce endpoints through links and HTTP headers.'],
    ['native-discovery','Native discovery','Publish guides, negotiate Markdown and count public requests from ASGI, ASP.NET Core, Go and Axum.'],
    ['public-documents','Public documents','Serve Markdown, express content preferences and count requests.'],
    ['storefront','Catalogs & forms','Publish product metadata and shopper-reviewed forms.']],
  ['Security',
    ['permissions','Permissions','Define what each caller can discover and execute.'],
    ['native-tools','Tool inputs and results','Parse and approve canonical arguments, test a quote in four languages and follow hook and result handling.'],
    ['native-oauth','Native OAuth walkthrough','Protect an inventory tool and exercise public client registration, PKCE, a scope check and token rotation on loopback.'],
    ['native-identity','Identity in native SDKs','Validate signed and opaque tokens, share quotas, and require a human decision in Python, .NET, Go and Rust.'],
    ['approver-integration','Human approvals','Connect human decisions to your identity provider.'],
    ['oauth-state','OAuth state','Share OAuth state across processes and plan for restarts.'],
    ['data-boundaries','Data boundaries','Understand outbound requests and which data leaves the application.'],
    ['validation','Schema validation','Check inputs and structured tool results.']],
  ['Integrations',
    ['native-openapi','Native OpenAPI import','Turn an existing API into selected MCP tools and export a reviewed registry listing.'],
    ['native-federation','Native federation','Plan and import external MCP tools and A2A skills. Check drift and resume tasks on another worker.'],
    ['connect','AgentGate Connect','Choose an embedded gateway or a separate service. Route a local quote across languages and check permissions.'],
    ['ucp','Universal Commerce Protocol','Expose a versioned shopping catalog over REST and MCP. Gate cart, checkout and order operations separately.'],
    ['native-ucp','Native UCP shopping','Offer the same catalog, cart transfer, checkout and order operations from a native application.'],
    ['native-payments','Native payments','Retry a $20 sandbox payment, read the receipt and recover from an uncertain provider outcome.'],
    ['native-checkout','Checkout and consent','Create an ACP session, handle retries and require signed AP2 mandates before dispatch.'],
    ['native-mpp','Paid resource delivery','Verify an MPP credential once and recover a purchased report across HTTP or MCP retries.'],
    ['mcp-registry','MCP Registry','Export a remote server manifest, verify the publisher and compare the listing with the live endpoint.'],
    ['payments','Payments','Explore experimental ACP, AP2 and MPP integration paths.'],
    ['openapi','OpenAPI import','Map selected API operations to tools.'],
    ['native-plugins','Plugin lifecycle','Register a tool under a namespace, identify the owner and change access on a running gateway.'],
    ['extending','Extensions','Connect plugins and hooks to your gateway.']],
  ['Production',
    ['multi-instance','State & storage','Choose between memory, Redis, PostgreSQL and SQLite.'],
    ['deployment','Deployment','Prepare a release and plan recovery.'],
    ['operations','Operations','Track side effects and safely reconcile an unknown outcome before retrying.'],
    ['native-operations','Native state & recovery','Recover an uncertain operation in four native runtimes. Move from a local SQLite exercise to shared storage.'],
    ['transactions','Transaction and recovery contracts','Share one purchase across routes. Test concurrent attempts, lost replies, recovery and cancellation in all five SDKs.'],
    ['contract-testing','Cross-protocol contract tests','Verify one read-only operation across MCP, WebMCP and A2A. Check the result, inventory and payment attempts in all five SDKs.'],
    ['mcp-analytics','MCP connection analytics','Count MCP operations by outcome in your own logging system. Compare discovery, handshakes, tool listings and calls in all five SDKs.'],
    ['efficiency','Response efficiency','Measure payloads, compact structured results and set CI budgets.'],
    ['doctor','AgentGate Doctor','Check website discovery and MCP connections. Use the CLI to inspect local stdio servers or run explicitly authorized tool tests.'],
    ['search-quality','Search quality','Test which records a query returns. Score saved rankings offline or check a trusted read-only MCP search tool locally.'],
    ['native-doctor','Native Doctor','Inspect websites and stdio servers with independent Python, .NET, Go and Rust engines.'],
    ['release-review','Release review','Compare MCP contracts with a reviewed baseline, inspect private access policies and inventory federated services.'],
    ['troubleshooting','Troubleshooting','Diagnose common configuration and runtime errors.']],
  ['Examples',
    ['rustbelt-bakehouse','Rustbelt Bakehouse','Follow a $20 quote through a production Next.js storefront. See how the bakery tests three protocols, coordinates two checkout paths and measures MCP calls.']],
  ['Releases',
    ['support','Feature maturity','Review stable, supported, preview and experimental features.'],
    ['compatibility','Compatibility','Find tested protocol revisions and supported clients.'],
    ['migration','Migration guide','Upgrade to TypeScript 4 or Connect 1. Review changes to identity, storage, MCP counters, contract tests and transaction recovery.'],
    ['protocol-upgrades','Protocol upgrades','Migrate MCP and A2A clients between revisions.']],
];
const order=['Getting started','Frameworks','Protocols','Security','Integrations','Production','Examples','Releases'];
const paths=slug=>slug==='doctor'?'doctor/':'docs/'+slug+'/';
const read=f=>readFileSync(root+f,'utf8').replace(/\r\n?/g,'\n');
const command='npm install '+pkg.name;
const home={
  path:'', title:'AgentGate', description:overview,
  group:'Overview',
  markdown:`# AgentGate

${overview}

- [Choose your language](/docs/languages/) to find the example, runtime and first command for each SDK.
- [Embed the TypeScript gateway](/docs/quickstart/) with the npm package.
- Host a gateway directly in [Python](/docs/native-python/), [.NET](/docs/native-dotnet/), [Go](/docs/native-go/) or [Rust](/docs/native-rust/) with the corresponding SDK.
- [Compare the five SDKs](/docs/language-reference/) or [run a separate gateway](/docs/connect/) to connect services.
- [Run native Doctor](/docs/native-doctor/) independently of the gateway.

## How a bakery handles a $20 quote

[Follow the Rustbelt Bakehouse integration](/docs/rustbelt-bakehouse/) from a request for two sliced loaves to a shopper-approved checkout.

- [Test search quality](/docs/search-quality/) with expected IDs and negative controls.
- [Check a quote over MCP, WebMCP and A2A](/docs/contract-testing/) and watch for unintended stock holds.
- [Recover a lost checkout reply](/docs/transactions/) without starting a second purchase.
- [Count MCP operations](/docs/mcp-analytics/) in your application and separate probes from tool calls.

## Learn more

- [Understand the architecture](/docs/concepts/)
- [Compare protocols and adoption criteria](/docs/protocol-adoption/)
- [Publish MCP tools](/docs/mcp/)
- [List a remote server in the MCP Registry](/docs/mcp-registry/)
- [Add browser tools with WebMCP](/docs/webmcp/)
- [Exchange messages with A2A](/docs/a2a/)
- [Search the TypeScript API reference](/reference/)
- [Try the playground](/playground/)
- [Check a deployment with Doctor](/doctor/)
- [Review changes before deployment](/docs/release-review/)
- [Browse examples](/examples/)
- [See changes](/changelog/)

MIT licensed. The TypeScript package (${version}) has zero runtime dependencies. The Connect SDKs have independent versions and dependencies.
`
};
function shell(args) {
  return execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:8e6}).replace(/\r\n?/g,'\n');
}
function archive(v) {
  // Read only Markdown from release tags. Never execute historical packages or scripts.
  const ref='v'+v, dir='v/'+v+'/';
  const available=new Set(shell(['ls-tree','-r','--name-only',ref,'docs/']).trim().split('\n'));
  const pages=[];
  for(const [group,...items] of list) for(const [slug,title] of items){
    const file='docs/'+slug+'.md';
    if(available.has(file)) pages.push({path:dir+paths(slug),source:file,group,title,archived:v,
      description:`${title} from the AgentGate ${v} release.`,markdown:shell(['show',ref+':'+file])});
  }
  const links=pages.map(p=>`- [${p.title}](/${p.path})`).join('\n');
  pages.unshift({path:dir,archived:v,group:'Getting started',title:'Release documentation',
    description:'Documentation shipped with AgentGate '+v+'.',
    markdown:`# AgentGate ${v}

This archive preserves the guides in the [${ref} release](${git}/tree/${ref}). For the current quickstart and generated API, use the [current documentation](/docs/).

## Install this release

`+'```sh\n'+command+'@'+v+'\n```\n\n## Guides\n\n'+links+'\n'});
  return pages;
}
export function content(){
  const pages=guidePages(root);
  for(const [group,...items] of list) for(const [slug,title,description] of items){
    const source='docs/'+slug+'.md';
    pages.push({path:paths(slug),title,group,description,source,markdown:read(source).replaceAll('npx agentgate ','npx @bdbrown4/agentgate ')});
  }
  pages.push({path:'changelog/',title:'Changelog',group:'Releases',description:'Features, fixes and breaking changes by release.',source:'CHANGELOG.md',markdown:read('CHANGELOG.md')});
  pages.sort((a,b)=>order.indexOf(a.group)-order.indexOf(b.group));
  for(const p of pages) {
    const slug=p.path.split('/')[1];
    if(!p.source) p.source='site/guides/'+({'docs/':'index','examples/':'examples'}[p.path]||slug)+'.md';
    p.maturity=({'transactions':'Supported','search-quality':'Supported','contract-testing':'Supported','mcp-analytics':'Supported','native-configuration':'Supported','native-cli':'Supported','language-reference':'Supported','native-python':'Supported','native-dotnet':'Supported','native-go':'Supported','native-rust':'Supported',connect:'Supported','native-discovery':'Supported','native-openapi':'Supported','native-federation':'Supported','native-ucp':'Experimental','native-payments':'Experimental','native-checkout':'Experimental','native-mpp':'Experimental','native-tools':'Supported','native-operations':'Supported','native-oauth':'Supported','native-protocols':'Supported','native-plugins':'Supported','native-identity':'Supported','native-doctor':'Supported',ucp:'Experimental',payments:'Experimental',webmcp:'Preview',a2a:'Supported','a2a-reply':'Supported',federation:'Supported','release-review':'Preview',mcp:'Stable',efficiency:'Stable',discovery:'Stable',authentication:'Stable'})[slug] || (p.path==='doctor/'?'Stable':undefined);
  }
  const tags=build.tags;
  const majors=new Set();
  const versions=tags.filter(v=>{
    const minor=v.split('.').slice(0,2).join('.');
    if(majors.has(minor)||(build.released && v===version)||Number(v.split('.')[0])<2) return false;
    majors.add(minor);return true;
  }).slice(0,5);
  const refs=referencePages(root,version);
  return [home,...pages,...refs,{...playground,group:'Playground'},...versions.flatMap(archive)];
}

// Keep relative source links valid for readers of both HTML and raw Markdown.
export function resolveLinks(p, pages) {
  const snapshot=p.archived?'v'+p.archived:'main';
  const raw=new URL(p.source||'README.md','https://repo.invalid/');
  let inCode=false;
  p.markdown=p.markdown.split('\n').map(line=>{
    if(/^\s*(```|~~~)/.test(line)) inCode=!inCode;
    if(inCode) return line;
    return line.replace(/(!?\[[^\n]*?\]\()([^\s)]+)(?=\s|\))/g,(_,start,target)=>{
      if(/^([a-z]+:|#|\/\/)/i.test(target)) return start+target;
      if(target.startsWith('/')) return start+url(target);
      const u=new URL(target,raw), file=u.pathname.slice(1);
      const match=pages.find(page=>page.source===file&&page.archived===p.archived);
      if(match) return start+url(match.path)+u.hash;
      const path=file||'README.md';
      return start+(start.startsWith('!')?'https://raw.githubusercontent.com/bdbrown4/agentgate/'+snapshot+'/':git+'/blob/'+snapshot+'/')+path+u.hash;
    });
  }).join('\n');
}
