import { readFileSync } from 'node:fs';
import { base, icon, esc, root } from './ui.mjs';

const origin = readFileSync(root + 'demo/doctor/origin.txt', 'utf8').trim();
const catalog = readFileSync(root + 'demo/hosted/origin.txt', 'utf8').trim();
if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)) throw Error('Invalid Doctor service origin');
const endpoint = origin+'/check';

const views = [
  ['machineReadable','waypoints','Machine discovery','Can a client find a published MCP address?'],
  ['textOnly','text-align-start','Text-only visibility','Does the address survive conversion to plain text?'],
  ['connection','cable','Connection','Can a client connect and list tools anonymously?'],
];

export const liveDoctor = `<section id="live-doctor" aria-label="Check a public page" hidden>
<p class="dr-lead">Can an agent find your MCP server and connect to it? Check a public page in seconds, even if it uses another SDK.</p>
<form id="dr-form" data-endpoint="${esc(endpoint)}" data-demo="${esc(catalog)}/" novalidate>
  <div class="dr-line"><label for="dr-url">Website URL</label>
    <button id="dr-demo" type="button">${icon('play',14)} Run live example</button></div>
  <div class="dr-entry">
    <div class="dr-field">${icon('globe',18)}<input id="dr-url" type="text" inputmode="url" placeholder="example.com" maxlength="512" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="dr-privacy dr-error"></div>
    <button class="primary" id="dr-submit" type="submit">Run check ${icon('arrow-right',17)}</button>
    <button class="secondary" id="dr-stop" type="button" hidden>Cancel</button>
  </div>
  <div id="dr-error" role="alert" hidden></div>
  <p id="dr-privacy">${icon('shield-check',16)}<span>By running a check, you confirm permission to test this page and send its public URL to AgentGate. This hosted check never calls a business tool.</span></p>
</form>
<section class="dr-results" aria-label="MCP assessments">
  <div id="dr-progress" role="status" aria-atomic="true">What Doctor checks</div>
  <div class="dr-rows">
    ${views.map(([id,shape,title,prompt])=>`<div class="dr-row" data-view="${id}">
      <div class="dr-symbol">${icon(shape,18)}</div>
      <div><div class="dr-line"><strong>${title}</strong><span class="dr-badge"></span></div>
      <div class="dr-body" data-prompt="${esc(prompt)}">${prompt}</div><div class="dr-fix"></div></div>
    </div>`).join('')}
  </div>
  <div id="dr-extra" hidden>
    <p id="dr-meta"></p>
    <p id="dr-next" hidden>See <a href="${base}docs/discovery/">how to publish discovery links</a> or <a href="${base}docs/quickstart/">add your first MCP tool</a>.</p>
    <details><summary>Technical checks</summary><div id="dr-checks"></div></details>
    <p id="dr-note"></p>
    <div class="dr-actions"><button type="button" id="dr-copy">${icon('copy',15)} Copy summary</button>
      <button type="button" id="dr-download">${icon('download',15)} Save JSON</button>
      <button type="button" id="dr-local">${icon('terminal',15)} Use URL in CLI</button>
    </div><div id="dr-feedback" role="status"></div>
  </div>
</section>
</section>`;
