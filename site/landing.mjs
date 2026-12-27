import { base, build, icon, esc, copy, pkg, version, git, languages } from './ui.mjs';
import { codeBlock } from './render.mjs';
import { architecture } from './architecture.mjs';
import { liveDoctor } from './doctor.mjs';

const cards=[
  ['rocket','TypeScript quickstart','Embed the gateway and call your first MCP tool on localhost.','docs/quickstart/'],
  ['blocks','Native gateways','Serve a $20 quote directly from Python, .NET, Go or Rust.','docs/languages/'],
  ['stethoscope','Native Doctor','Inspect a site or local MCP server from your language without Node.js.','docs/native-doctor/'],
  ['waypoints','Protocol adoption','Compare integrations, tested workflows and support levels.','docs/protocol-adoption/'],
  ['shield-check','Access control','Set scopes, authenticate callers and require human approval.','docs/permissions/'],
  ['code-xml','Examples','Adapt recipes for a catalog, a user approval or a deployment check.','examples/']
];
export function landing(){
  const command='npm install '+pkg.name;
  const files=[
    ['Tool','gateway.ts',`import { createAgentGateway } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway({
  site: { name: 'Studio', url: 'https://studio.example' },
  mcp: {
    tools: [{
      name: 'studio_hours',
      description: 'Get the studio opening hours.',
      public: true,
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: {} },
      handler: () => ({
        content: [{ type: 'text', text: 'Mon–Fri, 9–5 ET' }]
      })
    }]
  }
});`],
    ['Request','POST /mcp',JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'studio_hours',arguments:{}}},null,2)],
    ['Result','Response',JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:'Mon–Fri, 9–5 ET'}]}},null,2)]
  ];
  return `<main class="home" id="main">
    <div class="wrap hero">
      <div class="intro">
        <a class="release" href="${base}changelog/"><span>${build.released?'v'+version:'Preview'}</span> What’s new ${icon('arrow-right',14)}</a>
        <h1>One gateway<br>for <em>AI agents.</em></h1>
        <p>Expose your app through MCP, WebMCP and A2A. Run the gateway and Doctor in your language. Decide which tools agents can find and who can call them.</p>
        <div class="ctas">
        <a class="primary" href="${base}docs/languages/">Get started ${icon('arrow-right',18)}</a>
        <a class="secondary" href="${base}playground/">${icon('square-terminal',18)} Open playground</a>
        </div>
        <nav class="languages" aria-label="Get started by language">${languages.map(([id,name])=>`<a href="${base}docs/languages/#${id}">${name}</a>`).join('<span aria-hidden="true">·</span>')}</nav>
      </div>
      ${architecture()}
    </div>
    <div class="facts"><div class="wrap">
      ${[['file-code-2','Compare SDKs','docs/language-reference/'],['blocks','AgentGate Connect','docs/connect/'],['stethoscope','Native Doctor','docs/native-doctor/'],['scale','MIT licensed',git+'/blob/main/LICENSE']].map(([name,text,path])=>`<a href="${path.startsWith('https:')?path:base+path}">${icon(name,19)}${text}</a>`).join('')}
    </div></div>
    <section class="wrap explore">
    <div class="section-title"><h2>Explore the docs</h2><a href="${base}docs/">All documentation ${icon('arrow-right',16)}</a></div>
    <div class="cards">${cards.map(([sym,title,detail,path])=>`<a class="card" href="${base+path}"><div><i>${icon(sym,21)}</i>${icon('arrow-up-right',18)}</div><h3>${title}</h3><p>${detail}</p></a>`).join('')}</div>
      <aside class="bakery" aria-labelledby="bakery-title">
        <h3 id="bakery-title"><a class="link" href="${base}docs/rustbelt-bakehouse/">How Rustbelt Bakehouse handles a $20 quote ${icon('arrow-right',17)}</a></h3>
        <p>See how the bakery <a href="${base}docs/contract-testing/">tests a quote three ways</a>, <a href="${base}docs/transactions/">prevents duplicate checkouts</a> and <a href="${base}docs/mcp-analytics/">counts MCP calls</a>.</p>
      </aside>
    </section>
    <section class="sample"><div class="wrap demo-row">
      <div><span class="eyebrow">TypeScript SDK</span>
      <h2>From function to<br>tool call.</h2><p>Start with a function that returns your opening hours. Give it a name, a schema and an access policy. See the request an MCP client sends and the reply it receives.</p>
      <div class="install"><span aria-hidden="true">$</span><code>${command}</code>${copy('Copy TypeScript install command')}</div>
      <div class="frameworks"><h3>Choose your framework</h3>${[['Node.js','node'],['Express','express'],['Next.js','next'],['Fetch API','fetch']].map(([name,id])=>`<a href="${base}docs/${id}/">${name}${icon('chevron-right',15)}</a>`).join('')}</div></div>
      <div class="code-tabs"><div class="tablist">${files.map(([label],i)=>`<button type="button" aria-pressed="${i===0}" aria-controls="sample-${i}">${label}</button>`).join('')}</div>
      ${files.map(([,title,text],i)=>`<div id="sample-${i}" ${i?'hidden':''}>${codeBlock(text,i?'json':'ts',title)}</div>`).join('')}</div>
    </div></section>
    <section class="wrap diagnosis"><div><span class="eyebrow">${icon('stethoscope')} AgentGate Doctor</span><h2>Can agents find your tools?</h2><p>Check a public page for discovery links, text-only visibility and MCP connectivity. Get a report in your browser without installing the SDK.</p></div><a class="secondary" href="${base}doctor/">Check your site ${icon('arrow-right',16)}</a></section>
  </main>`;
}

export const doctorPanel=liveDoctor+`<details id="dr-cli"><summary>${icon('terminal',17)} Build a private CLI command</summary>
<section class="diagnostic" aria-label="Doctor command builder">
<p>Enter a domain or page URL. Copy the command and run it in your terminal. This page keeps your input local.</p>
<div class="doctor-target"><label for="target">Website URL</label>
<button type="button" id="demo-preset" data-site="${esc(new URL('demo/',pkg.homepage).href)}" hidden>Use demo shop</button></div>
<input type="text" inputmode="url" id="target" placeholder="example.com/shop/" value="https://example.com" spellcheck="false" autocapitalize="none" autocomplete="off" aria-describedby="target-preview" aria-errormessage="doctor-error">
<p id="target-preview" role="status"></p>
<div class="switches"><label><input id="front" type="checkbox" checked> Negotiated Markdown and headers</label><label><input id="storefront" type="checkbox"> Storefront</label><label><input id="domain-root" type="checkbox"> Domain root</label><label><input id="json" type="checkbox"> JSON report</label></div>
<label for="registry-name">MCP Registry name (optional)</label>
<input type="text" id="registry-name" placeholder="com.example/storefront" maxlength="200" spellcheck="false" autocomplete="off" aria-describedby="registry-hint" aria-errormessage="doctor-error">
<p id="registry-hint">When you run the command, Doctor looks up this name in the official registry. Leave it blank to skip the lookup.</p>
<p id="demo-note" hidden>The demo command skips remote MCP, A2A and gateway guide checks. Edit the URL to return to your own settings.</p>
<div class="doc-cmd"><code>npx ${esc(pkg.name)} doctor https://example.com/ --front-door</code>${copy('Copy Doctor command')}</div>
<div class="invalid" id="doctor-error" role="alert" hidden></div>
<section id="doctor-sample" aria-labelledby="sample-title">
<div class="sample-heading"><h2 id="sample-title">Sample report</h2><a href="${base}demo/">Mentor Kitchen Supply ${icon('arrow-up-right',14)}</a></div>
<div class="sample-counts">
<span>${icon('circle-check',16)} 17 passed</span><span>0 warnings</span><span>0 failures</span><span>6 skipped</span><span>0 tool calls</span>
</div>
<p>All <strong>6 storefront checks</strong> passed. Doctor found <strong>12/12 products</strong> in HTML and Markdown, complete offers, checkout instructions and a WebMCP form.</p>
<p>This saved result covers the static demo shop. Its gateway runs in the browser, so the command skips checks that require a remote server.</p>
</section>
</section></details>`;
