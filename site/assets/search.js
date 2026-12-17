export const root = new URL('../',import.meta.url);
let index;
export function articles(){
  return index??=fetch(new URL('search.json',root),{redirect:'error'}).then(r=>{
    if(!r.ok) throw Error('Cannot load index');
    return r.json();
  }).catch(e=>{index=undefined;throw e});
}
export async function find(query,limit=12){
  const all=await articles();
  const q=query.trim().toLowerCase().slice(0,128);
  if(!q) return ['docs/quickstart/','docs/concepts/','docs/authentication/','reference/','playground/','doctor/'].map(path=>all.find(a=>a.path===path));
  const words=q.split(/\s+/g);
  return all.map(a=>{
    const title=a.title.toLowerCase(), path=a.path.toLowerCase();
    const sub=(a.description+' '+a.group).toLowerCase(), keywords=a.keywords.toLowerCase();
    let score=title===q?1000:title.startsWith(q)?300:title.includes(q)?150:0;
    for(const w of words){
      const point=title.includes(w)?90:path.split('/').includes(w)?55:sub.includes(w)?30:path.includes(w)?15:keywords.includes(w)?8:0;
      if(!point)return null;
      score+=point;
    }
    return {a,score};
  }).filter(Boolean).sort((a,b)=>b.score-a.score).slice(0,limit).map(x=>x.a);
}
