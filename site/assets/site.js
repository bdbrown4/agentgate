import {find,root} from './search.js';
const $=(s,e=document)=>e.querySelector(s), $$=(s,e=document)=>[...e.querySelectorAll(s)];
const html=document.documentElement;
$('.theme').onclick=()=>{
  html.dataset.theme=html.dataset.theme==='dark'?'light':'dark';
  try{localStorage.setItem('agentgate-theme',html.dataset.theme)}catch{}
};
function toggle(button,on){
  if(!button)return;
  button.setAttribute('aria-expanded',String(on));
  const panel=document.getElementById(button.getAttribute('aria-controls'));
  if(button.matches('.side-btn'))panel.classList.toggle('expanded',on);
  else panel.hidden=!on;
}
for(const btn of $$('.mobile,.side-btn')){
  btn.onclick=()=>toggle(btn,btn.getAttribute('aria-expanded')!=='true');
}
document.addEventListener('click',event=>{
  if(!event.target.closest('.drawer,.mobile'))toggle($('.mobile'),false);
});
const select=$('.version select');
if(select)select.onchange=()=>location.assign(select.value);
const sidebar=$('.sidebar'), current=$('.sidebar [aria-current]');
if(current&&sidebar)sidebar.scrollTop=Math.max(0,current.offsetTop-sidebar.clientHeight/2);
function resetNodes(){
  for(const other of $$('.node'))toggle(other,false);
  for(const line of $$('.wire'))line.classList.remove('active');
}
for(const node of $$('.node')){
  const panel=document.getElementById(node.getAttribute('aria-controls'));
  node.onclick=()=>{
    const open=panel.hidden;
    resetNodes();toggle(node,open);
    $('[data-line="'+node.dataset.node+'"]').classList.toggle('active',open);
  };
  $('button',panel).onclick=()=>{resetNodes();node.focus()};
}
document.addEventListener('click',e=>{if(!e.target.closest('.node,.node-detail'))resetNodes()});
for(const button of $$('.tablist button'))button.onclick=()=>{
  for(const other of $$('.tablist button')){
    other.setAttribute('aria-pressed',String(button===other));
    document.getElementById(other.getAttribute('aria-controls')).hidden=button!==other;
  }
};

// Enhance only the five-language comparison tables. Leave the source,
// no-script HTML, Markdown, search index and copy-page payload complete.
function sdkComparisons(){
  const names=['TypeScript','Python','.NET','Go','Rust'];
  const tables=$$('.prose .table-scroll table').filter(table=>
    [...(table.tHead?.rows[0]?.cells??[])].map(cell=>cell.textContent.trim()).join('|')===names.join('|'));
  if(!tables.length)return;
  const controls=[];
  const pairs=names.flatMap((_,a)=>names.slice(a+1).map((_,offset)=>[a,a+1+offset]));
  function show(index,anchor){
    // A shorter table above the current section must not move it out of view.
    const top=anchor.getBoundingClientRect().top;
    const pair=pairs[index-1];
    for(const [i,table] of tables.entries()){
      controls[i].selectedIndex=index;
      table.classList.toggle('sdk-pair',index!==0);
      for(const row of table.rows)for(const cell of row.cells){
        cell.hidden=Boolean(pair&&!pair.includes(cell.cellIndex));
      }
      table.parentElement.scrollLeft=0;
    }
    window.scrollBy({top:anchor.getBoundingClientRect().top-top,behavior:'instant'});
  }
  for(const table of tables){
    const picker=document.createElement('select');
    picker.add(new Option('All five SDKs','all'));
    for(const [a,b] of pairs)picker.add(new Option(names[a]+' + '+names[b],a+'-'+b));
    const label=document.createElement('label');
    label.className='sdk-view';
    label.append('Compare',picker);
    picker.setAttribute('aria-label','Compare SDKs in all tables on this page');
    picker.onchange=()=>show(picker.selectedIndex,picker);
    controls.push(picker);
    table.parentElement.before(label);
    table.classList.add('sdk-columns');
    for(const header of table.tHead.rows[0].cells)header.scope='col';
    // Keep identifiers intact for copy/paste while allowing breaks at word boundaries.
    for(const code of $$('td code',table)){
      if(code.childElementCount)continue;
      const value=code.textContent;
      const words=[];
      let start=0;
      for(const match of value.matchAll(/::|[._]|[a-z0-9](?=[A-Z])|(?=\[)/g)){
        const end=match.index+match[0].length;
        if(end>start&&end<value.length){
          words.push(value.slice(start,end),document.createElement('wbr'));
          start=end;
        }
      }
      if(words.length)code.replaceChildren(...words,value.slice(start));
    }
  }
}
sdkComparisons();

const dialog=$('.palette'),input=$('#query'), results=$('#results');
if(/Mac|iPhone|iPad/.test(navigator.platform))$('.search kbd').textContent='⌘ K';
let selected=0, request=0;
function activate(i,scroll=false){
  const list=$$('[role=option]',results);
  if(!list.length)return;
  selected=(i+list.length)%list.length;
  for(const [j,opt] of list.entries())opt.setAttribute('aria-selected',String(j===selected));
  input.setAttribute('aria-activedescendant',list[selected].id);
  if(scroll)list[selected].scrollIntoView({block:'nearest'});
}
async function show(){
  const id=++request;
  $('.search-label').textContent='Searching…';
  try{
    const entries=await find(input.value,20);
    if(id!==request)return;
    results.replaceChildren();results.scrollTop=0;
    input.removeAttribute('aria-activedescendant');
    $('.search-label').textContent=!entries.length?'No matches. Try a tool name, protocol or framework.':input.value.trim()?'Results':'Popular destinations';
    for(const [i,item] of entries.entries()){
      const a=document.createElement('a');a.id='match-'+i;a.role='option';a.href=new URL(item.path,root).href;a.tabIndex=-1;
      const title=document.createElement('b');title.textContent=item.title;
      const text=document.createElement('small');text.textContent=(item.kind||item.group)+' · '+item.description;
      a.append(title,text);a.onpointermove=()=>activate(i);
      results.append(a);
    }
    activate(0);
  }catch{$('.search-label').textContent='Could not load the search index. Try again.'}
}
function openSearch(){
  if(!dialog.open)dialog.showModal();
  input.focus();input.select();show();
}
$('[data-search]').onclick=openSearch;
$('[data-close]').onclick=()=>dialog.close();
dialog.onclick=e=>{if(e.target===dialog)dialog.close()};
input.oninput=show;
document.addEventListener('keydown',e=>{
  if((e.key.toLowerCase()==='k'&&(e.metaKey||e.ctrlKey))||
     (e.key==='/'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.target.matches('input,select,textarea,[contenteditable]'))){
    e.preventDefault();openSearch();
  }else if(e.key==='Escape'){
    resetNodes();toggle($('.mobile'),false);toggle($('.side-btn'),false);
  }else if(dialog.open){
    if(['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();activate(selected+(e.key==='ArrowDown'?1:-1),true)}
    if(e.key==='Enter'&&e.target===input){e.preventDefault();$('[aria-selected=true]',results)?.click()}
  }
});
let timer;
function toast(msg){
  const t=$('#toast');t.textContent=msg;t.classList.add('visible');
  clearTimeout(timer);timer=setTimeout(()=>t.classList.remove('visible'),2400);
}
for(const button of $$('[data-markdown],.copy')){
  button.onclick=async()=>{
    try{
      const md=button.dataset.markdown;
      let data;
      if(md){
        const res=await fetch(md);
        if(!res.ok)throw Error('No Markdown found');
        data=await res.text();
      }else data=$('code',button.closest('.snippet,.install,.doc-cmd')).textContent;
      await navigator.clipboard.writeText(data);
      button.classList.add('copied');
      setTimeout(()=>button.classList.remove('copied'),1700);
      toast(md?'Markdown copied':'Copied to clipboard');
    }catch{toast('Copy unavailable. Open the text and copy it manually.')}
  }
}
const toc=$$('.right nav a').map(a=>[a,document.getElementById(a.hash.slice(1))]).filter(x=>x[1]);
if(toc.length){
  let active;
  const follow=()=>{
    const next=toc.findLast(([,el])=>el.getBoundingClientRect().top<134)?.[0]||toc[0][0];
    if(active===next)return;
    active?.removeAttribute('aria-current');active=next;next.setAttribute('aria-current','location');
    const right=$('.right'),rect=next.getBoundingClientRect();
    if(rect.bottom>window.innerHeight||rect.top<90)right.scrollTop=next.offsetTop-right.clientHeight/2;
  };
  window.addEventListener('scroll',follow,{passive:true});follow();
}
// Only put a simple HTTP(S) address into a command someone will paste into a
// shell. Discard page anchors in the browser and never copy a query or userinfo.
function doctorSite(input){
  const [address]=input.trim().split('#',1);
  const explicit=/^https?:\/\//i.test(address);
  const hostAndPath=address.replace(/^https?:\/\//i,'');
  if(!/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?(?:\/[a-z0-9._~/-]*)?$/i.test(hostAndPath))return;
  try{
    const site=new URL(explicit?address:'https://'+address);
    if(!explicit&&site.hostname!=='localhost'&&!/[.:]/.test(site.hostname))return;
    return site;
  }catch{return}
}
if($('#target')){
  const target=$('#target'),preview=$('#target-preview'),registry=$('#registry-name');
  const front=$('#front'),shop=$('#storefront'),domain=$('#domain-root'),json=$('#json');
  const preset=$('#demo-preset'),cmd=$('.doc-cmd'),error=$('#doctor-error');
  let saved;
  function restore(address){
    target.value=address;
    front.checked=saved.front;shop.checked=saved.shop;domain.checked=saved.domain;
    json.checked=saved.json;registry.value=saved.registry;
    saved=undefined;
  }
  function update(){
    // The exclusions belong to the preset only, never to the next site.
    if(saved&&target.value!==preset.dataset.site)restore(target.value);
    const demo=!!saved;
    preset.textContent=demo?'Restore settings':'Use demo shop';
    $('#demo-note').hidden=!demo;
    for(const field of [registry,registry.labels[0],$('#registry-hint')])field.hidden=demo;
    for(const field of [front,shop,domain,registry])field.disabled=demo;
    const site=doctorSite(target.value),name=registry.value.trim();
    const validName=!name||/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(name);
    registry.setAttribute('aria-invalid',String(!validName));
    target.setAttribute('aria-invalid',String(!site));
    preview.textContent=site?'Page · '+site.href+(domain.checked?'   |   Domain root · '+site.origin+'/':'')+
      (target.value.includes('#')?'   |   Section anchor omitted':''):'';
    cmd.hidden=!site||!validName;
    error.hidden=!cmd.hidden;
    if(cmd.hidden){
      $('code',cmd).textContent='';
      error.textContent=site?'Enter a registry name such as com.example/storefront or leave it blank.':
        'Enter a domain or an HTTP(S) URL with a simple path. Omit credentials and query strings.';
      return;
    }
    $('code',cmd).textContent=['npx @bdbrown4/agentgate doctor',site.href,front.checked&&'--front-door',
      shop.checked&&'--storefront',domain.checked&&'--domain-root',name&&'--registry '+name,
      demo&&'--disable mcp,a2a,guides',json.checked&&'--json'].filter(Boolean).join(' ');
  }
  preset.hidden=false;
  preset.onclick=()=>{
    if(saved)restore(saved.address);
    else{
      saved={address:target.value,front:front.checked,shop:shop.checked,domain:domain.checked,
        json:json.checked,registry:registry.value};
      target.value=preset.dataset.site;
      front.checked=false;shop.checked=true;domain.checked=false;json.checked=false;registry.value='';
    }
    update();
  };
  for(const el of $$('.diagnostic input'))el.addEventListener('input',update);
  update();
}
