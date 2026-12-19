import { base, icon, esc, copy, pkg, version, git } from './ui.mjs';
import { codeBlock } from './render.mjs';
import { architecture } from './architecture.mjs';

const cards=[
  ['rocket','Quickstart','Serve your first MCP tool and verify a request end to end.','docs/quickstart/'],
  ['braces','API reference','Look up types, options and signatures for each SDK entry point.','reference/'],
  ['square-terminal','Playground','Run a tool, inspect a reply and build a working configuration.','playground/'],
  ['waypoints','Protocol adoption','Compare integrations, tested workflows and support levels.','docs/protocol-adoption/'],
  ['shield-check','Access control','Set scopes, authenticate callers and require human approval.','docs/permissions/'],
  ['blocks','Examples','Adapt recipes for a catalog, a user approval or a deployment check.','examples/']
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
        <a class="release" href="${base}changelog/"><span>v${version}</span> What’s new ${icon('arrow-right',14)}</a>
        <h1>One gateway<br>for <em>AI agents.</em></h1>
        <p>Define your capabilities once. Expose them through the protocols agents already use. Connect MCP, WebMCP and A2A with one TypeScript SDK.</p>
        <div class="ctas">
        <a class="primary" href="${base}docs/quickstart/">Get started ${icon('arrow-right',18)}</a>
        <a class="secondary" href="${base}playground/">${icon('square-terminal',18)} Open playground</a>
        </div>
        <div class="install"><span aria-hidden="true">$</span><code>${command}</code>${copy('Copy install command')}</div>
      </div>
      ${architecture()}
    </div>
    <div class="facts"><div class="wrap">
      ${[['file-code-2','TypeScript native','reference/'],['package','Zero runtime dependencies','docs/'],['plug','Fetch API compatible','docs/fetch/'],['scale','MIT licensed',git+'/blob/main/LICENSE']].map(([name,text,path])=>`<a href="${path.startsWith('https:')?path:base+path}">${icon(name,19)}${text}</a>`).join('')}
    </div></div>
    <section class="wrap explore">
    <div class="section-title"><h2>Explore the docs</h2><a href="${base}docs/">All documentation ${icon('arrow-right',16)}</a></div>
    <div class="cards">${cards.map(([sym,title,detail,path])=>`<a class="card" href="${base+path}"><div><i>${icon(sym,21)}</i>${icon('arrow-up-right',18)}</div><h3>${title}</h3><p>${detail}</p></a>`).join('')}</div>
    </section>
    <section class="sample"><div class="wrap demo-row">
      <div><span class="eyebrow">Inside the gateway</span>
      <h2>From function to<br>tool call.</h2><p>Start with a function that returns your opening hours. Give it a name, a schema and an access policy. See the request an MCP client sends and the reply it receives.</p>
      <a class="link" href="${base}docs/mcp/">Learn how MCP works ${icon('arrow-right',16)}</a>
      <div class="frameworks"><h3>Choose your framework</h3>${[['Node.js','node'],['Express','express'],['Next.js','next'],['Fetch API','fetch']].map(([name,id])=>`<a href="${base}docs/${id}/">${name}${icon('chevron-right',15)}</a>`).join('')}</div></div>
      <div class="code-tabs"><div class="tablist">${files.map(([label],i)=>`<button type="button" aria-pressed="${i===0}" aria-controls="sample-${i}">${label}</button>`).join('')}</div>
      ${files.map(([,title,text],i)=>`<div id="sample-${i}" ${i?'hidden':''}>${codeBlock(text,i?'json':'ts',title)}</div>`).join('')}</div>
    </div></section>
    <section class="wrap diagnosis"><div><span class="eyebrow">${icon('stethoscope')} AgentGate Doctor</span><h2>Can agents find your tools?</h2><p>See how clients find your MCP server, what survives a text-only fetch and whether Doctor can connect and list tools. Doctor never calls a business tool.</p></div><a class="secondary" href="${base}doctor/">Build a Doctor command ${icon('arrow-right',16)}</a></section>
  </main>`;
}

export const doctorPanel=`<section class="diagnostic">
<p>Enter your site’s public URL to generate a command. Run it in your terminal. Your URL stays in this browser.</p>
<label for="target">Website URL</label>
<input type="url" id="target" placeholder="https://example.com" value="https://example.com" spellcheck="false" autocomplete="off">
<div class="switches"><label><input id="front" type="checkbox" checked> Negotiated Markdown and headers</label><label><input id="storefront" type="checkbox"> Storefront</label><label><input id="domain-root" type="checkbox"> Domain root</label><label><input id="json" type="checkbox"> JSON report</label></div>
<label for="registry-name">MCP Registry name (optional)</label>
<input type="text" id="registry-name" placeholder="com.example/storefront" maxlength="200" spellcheck="false" autocomplete="off" aria-describedby="registry-hint">
<p id="registry-hint">When you run the command, Doctor looks up this name in the official registry. Leave it blank to skip the lookup.</p>
<div class="doc-cmd"><code>npx ${esc(pkg.name)} doctor https://example.com/ --front-door</code>${copy('Copy Doctor command')}</div>
<div class="invalid" role="alert" hidden></div>
<details><summary>How a working server can be hard to find</summary><ul>
<li><strong>Machine-readable discovery (pass)</strong> · A typed HTTP link points to the MCP endpoint.</li>
<li><strong>Text-only discoverability (warn)</strong> · A reader that drops links loses the address. Write the full URL in the page text or its Markdown.</li>
<li><strong>Connection readiness (pass)</strong> · Doctor completed the handshake and listed tools. A client may still require approval.</li>
</ul></details>
</section>`;
