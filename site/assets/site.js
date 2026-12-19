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
if($('#target')){
  const update=()=>{
    const cmd=$('.doc-cmd'),name=$('#registry-name').value.trim(),error=$('.invalid');
    const validName=!name||/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\/[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(name);
    $('#registry-name').setAttribute('aria-invalid',String(!validName));
    $('#target').setAttribute('aria-invalid','false');
    cmd.hidden=true;error.hidden=false;
    try{
      const u=new URL($('#target').value);
      if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||
        !/^[a-z0-9.:\[\]-]+$/i.test(u.host)||!/^\/[a-z0-9._~/-]*$/i.test(u.pathname))throw Error();
      if(!validName){error.textContent='Enter a registry name such as com.example/storefront or leave it blank.';return}
      $('code',cmd).textContent='npx @bdbrown4/agentgate doctor '+u.origin+u.pathname+($('#front').checked?' --front-door':'')+($('#storefront').checked?' --storefront':'')+($('#domain-root').checked?' --domain-root':'')+(name?' --registry '+name:'')+($('#json').checked?' --json':'');
      error.hidden=true;cmd.hidden=false;
    }catch{
      $('#target').setAttribute('aria-invalid','true');
      error.textContent='Use a public HTTP or HTTPS URL with a simple path. Omit credentials, query strings and fragments.';
    }
  };
  for(const el of $$('.diagnostic input'))el.addEventListener('input',update);
  update();
}
