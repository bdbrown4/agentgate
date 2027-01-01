import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { documentationBuild } from './release.mjs';

export const root = fileURLToPath(new URL('../',import.meta.url));
export const pkg = JSON.parse(readFileSync(root+'sdks/typescript/package.json','utf8'));
export const version = pkg.version;
export const build = documentationBuild(root, version);
export const base = new URL(pkg.homepage).pathname;
export const url = path => new URL(path.replace(/^\/+/,''),pkg.homepage).href;
export const git = 'https://github.com/bdbrown4/agentgate';
export const languages = [
  ['typescript', 'TypeScript'], ['python', 'Python'], ['net', '.NET'], ['go', 'Go'], ['rust', 'Rust']
];
export const overview = 'Connect your app to AI agents through MCP, WebMCP and A2A. Run the gateway and Doctor in TypeScript, Python, .NET, Go or Rust.';
export const npm = 'https://www.npmjs.com/package/'+pkg.name;
export const esc = s => String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const shapes = new Map();
export function icon(name,size=18) {
  if(!shapes.has(name)){
    const svg=readFileSync(new URL('./node_modules/lucide-static/icons/'+name+'.svg',import.meta.url),'utf8');
    shapes.set(name,svg.slice(svg.indexOf('>',svg.indexOf('<svg'))+1,svg.indexOf('</svg>')).replace(/\s+/g,' '));
  }
  return `<svg class="icon" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${shapes.get(name)}</svg>`;
}
export const glyph = `<path d="M2 35V12L21 2l19 10v23l-7 4V16L21 9.7 9 16v23z"/><path d="M14 40V19l7-3.7 7 3.7v21l-7-3.6V23l-1 .5V37z"/>`;
export const logo = `<svg width="33" height="33" aria-hidden="true" viewBox="0 0 42 42" fill="currentColor">${glyph}</svg>`;
export const brand = `<a href="${base}" class="brand" aria-label="AgentGate home">${logo}AgentGate</a>`;
export const copy = (label='Copy code',attr='') => `<button type="button" class="ib copy" aria-label="${label}" title="${label}" ${attr}>${icon('copy',16)}${icon('check',16)}</button>`;
export const nav = [
  ['Documentation','docs/','book-open'],['API Reference','reference/','braces'],
  ['Playground','playground/','square-terminal'],['Doctor','doctor/','stethoscope']
];
export function header(p){
  const links=nav.map(([title,path])=>`<a ${(p.path.startsWith(path)||(path==='docs/'&&p.path.startsWith('examples/')))?'aria-current="page"':''} href="${base+path}">${title}</a>`).join('');
  return `<a class="skip" href="#main">Skip to content</a>
  <header class="top"><div class="wrap top-in">
  ${brand}<nav aria-label="Main">${links}</nav>
  <div class="actions">
  <button type="button" class="search" data-search aria-label="Search documentation">${icon('search',17)}<span>Search docs</span><kbd>Ctrl K</kbd></button>
  <a class="ib github" href="${git}" aria-label="AgentGate on GitHub" title="GitHub">${icon('github',21)}</a>
  <button type="button" class="ib theme" aria-label="Switch theme" title="Switch theme">${icon('moon',19)}${icon('sun',20)}</button>
  <button type="button" class="ib mobile" aria-controls="mobile-nav" aria-expanded="false" aria-label="Navigation">${icon('menu',23)}</button>
  </div></div></header>
  <div class="drawer" hidden id="mobile-nav"><nav aria-label="Mobile navigation">${links}<a href="${base}examples/">Examples</a><a href="${base}changelog/">Changelog</a><a href="${git}">GitHub ${icon('arrow-up-right',15)}</a></nav></div>
  <dialog class="palette" aria-label="Search documentation">
  <div class="query">${icon('search',21)}<input type="search" id="query" aria-label="Search documentation" placeholder="Search guides, types, and functions…" autocomplete="off" spellcheck="false" role="combobox" aria-controls="results" aria-expanded="true" aria-autocomplete="list"><button class="ib" type="button" aria-label="Close search" data-close>${icon('x')}</button></div>
  <div class="search-label" role="status"></div><div id="results" role="listbox" aria-label="Results"></div>
  <div class="hints"><span>↑ ↓ Navigate</span><span>↵ Open</span><span>Esc Close</span></div>
  </dialog>`;
}
export function footer(counts){
  const columns=[
    ['Learn',['Choose your language','docs/languages/'],['TypeScript quickstart','docs/quickstart/'],['AgentGate Connect','docs/connect/'],['Examples','examples/'],['Storefront demo','demo/']],
    ['Develop',['TypeScript API','reference/'],['Playground','playground/'],['Doctor','doctor/'],['Native Doctor','docs/native-doctor/'],['Changelog','changelog/']],
    ['Resources',['GitHub',git],['npm',npm],['Agent guide','agents.md'],['llms.txt','llms.txt']]
  ];
  return `<footer class="foot"><div class="wrap foot-in"><div>${brand}<p>Open-source gateway for<br>MCP, WebMCP and A2A.</p></div>
  ${columns.map(([title,...links])=>`<div><strong>${title}</strong>${links.map(([text,path])=>`<a href="${path.startsWith('https:')?path:base+path}">${text}</a>`).join('')}</div>`).join('')}</div>
  ${counts?`<details class="wrap foot-privacy"><summary>Usage counts and privacy</summary>
  <p>We count visits to the homepage and current docs, plus successful runs you start in the playground. Each request body contains only an event name. We send no cookies, visitor IDs, page URLs or playground inputs. We keep daily totals for up to 90 days and honor Do Not Track and Global Privacy Control. Hosting providers may keep separate request logs.</p></details>`:''}
  <div class="wrap foot-end"><span>AgentGate · TypeScript ${build.typescriptReleased ? 'v'+version : 'preview '+version}</span><a href="${git}/blob/main/LICENSE">MIT License</a><a href="${base}credits.txt">Credits</a></div></footer>`;
}
