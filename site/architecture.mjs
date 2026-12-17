import { base, glyph, icon } from './ui.mjs';

// Isometric plates. Each layer has its own depth, contact shadow and edge details.
const top='M171 0 Q158 -7 171 -14 L297 -83 Q310 -90 323 -83 L449 -14 Q462 -7 449 0 L323 69 Q310 76 297 69Z';
function plate(y,height,face,left,right) {
  return `<g transform="translate(0 ${y})">
    <path d="${top}" transform="translate(0 ${height+15})" fill="#23180f" opacity=".22" filter="url(#shadow)"/>
    <path d="M164.5 -7V${height-7}Q164.5 ${height-3} 171 ${height}L297 ${height+69} Q303 ${height+72.5} 310 ${height+72.5}V72.5L171 0 Q164.5 -3 164.5 -7Z" fill="url(#${left})"/>
    <path d="M455.5 -7V${height-7}Q455.5 ${height-3} 449 ${height}L323 ${height+69} Q317 ${height+72.5} 309.6 ${height+72.5}V72.5L449 0 Q455.5 -3 455.5 -7Z" fill="url(#${right})"/>
    <path d="${top}" fill="url(#${face})" stroke="${face==='orange'?'#fc5e27':'#a2a4a8'}" stroke-width=".8"/>
    <path d="M165 -8Q164 -4 171 0 L297 69Q310 76 323 69L449 0Q456 -4 455 -8" fill="none" stroke="#fff" opacity=".65" stroke-width="1.5"/>
  </g>`;
}
const labels=[
  ['MCP','blocks','mcp',92,96,'Remote tools','Publish tools, resources and prompts for MCP clients.'],
  ['WebMCP','globe','webmcp',508,78,'Browser tools','Expose page actions in browsers that support WebMCP.'],
  ['A2A','workflow','a2a',538,278,'Agent messaging','Accept messages and delegate work between agents.'],
  ['Your app','code-xml','concepts',113,350,'Application logic','Your handlers decide what data to return and which actions to take.']
];
export function architecture(){
  const gradients={
    orange:['#ff8243','#ff5f1f','#fa4810'],amber:['#da3304','#ff6116','#ed3800'],russet:['#ee4003','#b92500','#ee4405'],
    ivory:['#fdfdfc','#fff','#e6e6e4'],light:['#aaaeb3','#fdfdfc','#c5c5c6'],grey:['#cccdd1','#9a9ba0','#dededa'],
    steel:['#46474c','#2e3035','#5c5e61'],black:['#24252a','#44474e','#1f2125'],charcoal:['#34363c','#111317','#414348']
  };
  const traces=['M92 96v24q0 7 8 11l108 59','M508 78v23q0 7-8 11l-89 49','M538 278v-13q0-6-9-11l-91-50','M113 350v-23q0-7 8-11l56-31'];
  return `<figure class="diagram" aria-label="Explore the AgentGate architecture">
  <svg viewBox="0 0 620 458" class="stack" aria-hidden="true">
    <defs>
    ${Object.entries(gradients).map(([id,[a,b,c]])=>`<linearGradient id="${id}" x2="100%" y2="${['orange','ivory','steel'].includes(id)?'100%':'0%'}"><stop stop-color="${a}"/><stop offset="48%" stop-color="${b}"/><stop offset="100%" stop-color="${c}"/></linearGradient>`).join('')}
    <filter id="shadow" x="-60%" y="-80%" width="220%" height="290%"><feGaussianBlur stdDeviation="12"/></filter>
    <filter id="lightwash" x="-60%" y="-80%" width="220%" height="290%"><feGaussianBlur stdDeviation="9"/></filter>
    <pattern id="iso" width="72" height="40" patternUnits="userSpaceOnUse"><path d="m0 0 72 40M72 0 0 40" fill="none" stroke="currentColor" stroke-width=".6" opacity=".13"/><circle cx="36" cy="20" r="1.25" fill="currentColor" opacity=".3"/></pattern>
    <radialGradient id="fade"><stop offset=".45" stop-color="white"/><stop offset="1" stop-color="white" stop-opacity="0"/></radialGradient>
    <mask id="soft"><rect width="620" height="458" fill="url(#fade)"/></mask>
    </defs>
    <g mask="url(#soft)"><rect width="620" height="458" fill="url(#iso)" transform="translate(4 5)"/></g>
    <g stroke="currentColor" opacity=".37" stroke-width="1.25">
    ${[[40,224],[112,184],[220,405],[472,365],[578,185],[220,65],[40,304]].map(([x,y])=>`<path d="M${x-4} ${y}h8m-4 -4v8"/>`).join('')}</g>
    ${traces.map((d,i)=>`<g class="wire" data-line="${i}"><path d="${d}" stroke="currentColor" stroke-width="1.6" fill="none" opacity=".52"/><path d="${d}" stroke="#fd561a" stroke-width="2.2" fill="none" stroke-dasharray="6 155" stroke-linecap="round" class="signal" style="animation-delay:-${i*0.9}s"/></g>`).join('')}
    <ellipse cx="315" cy="344" rx="133" ry="49" fill="#271b0f" opacity=".18" filter="url(#shadow)"/>
    ${plate(303,26,'steel','black','charcoal')}
    <g transform="matrix(1 .547 0 1 183 13)">
      ${Array.from({length:13},(_,i)=>`<rect x="${i*4}" y="303" width="2" height="11" rx="1" fill="#101114"/>`).join('')}
    </g>
    <g transform="matrix(1 -.547 0 1 325 376)">
    ${Array.from({length:23},(_,i)=>`<rect x="${i*5}" y="4" width="2.3" height="12" rx="1.1" fill="${i<3?'#ff6824':'#101216'}"/>`).join('')}</g>
    ${plate(240,23,'ivory','light','grey')}
    <path d="${top}" transform="translate(0 236) translate(310 0) scale(.95) translate(-310 0)" fill="#ff6415" opacity=".55" filter="url(#lightwash)"/>
    <g transform="matrix(1 .547 0 1 187 256)"><rect x="0" width="42" height="5" rx="2.5" fill="#6e7174"/><rect width="30" x="1" y="1" height="3" rx="1.5" fill="#ff5418"/></g>
    <g transform="matrix(1 -.547 0 1 328 319)">${[0,9,18].map(x=>`<ellipse cx="${x}" rx="2.7" ry="3.2" fill="#ff5618" stroke="#a74416" stroke-width=".6"/>`).join('')}</g>
    <g transform="matrix(1 -.547 0 1 402 275)">${Array.from({length:8},(_,i)=>`<rect x="${i*4}" width="1.8" height="10" rx=".9" fill="#75767a"/>`).join('')}</g>
    ${plate(176,24,'orange','amber','russet')}
    <path transform="translate(310 169) scale(.925) translate(-310 7)" d="${top}" fill="none" stroke="#ffb184" stroke-width="1.2"/>
    <g transform="translate(310 168) scale(1 .71) rotate(-30) scale(2.12) translate(-21 -21)" fill="white">${glyph}</g>
    <g transform="matrix(1 .547 0 1 185 194)">${[0,9,18].map(x=>`<ellipse cx="${x}" rx="2.3" ry="2.8" fill="#fff4d6"/>`).join('')}</g>
    <g transform="matrix(1 -.547 0 1 337 256)">
    <text fill="white" font-size="13" font-weight="650" letter-spacing="-.3">AgentGate</text></g>
    <g fill="#ff5a1d" stroke="#fff" stroke-width="1.6"><circle cx="192" cy="181" r="4"/><circle cx="430" cy="151" r="4"/><circle cx="454" cy="213" r="4"/><circle cx="166" cy="291" r="4"/></g>
  </svg>
  ${labels.map(([name,sym,path,x,y,title,desc],i)=>`<button type="button" class="node n${i}" style="left:${x/6.2}%;top:${y/4.58}%" aria-controls="detail-${i}" aria-expanded="false" data-node="${i}">${icon(sym,17)}${name}</button>
  <div hidden id="detail-${i}" class="node-detail"><button class="ib" aria-label="Close" type="button">${icon('x',16)}</button><b>${title}</b><p>${desc}</p><a href="${base}docs/${path}/">Read the guide ${icon('arrow-right',14)}</a></div>`).join('')}
  </figure>`;
}
