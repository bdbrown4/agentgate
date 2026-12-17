import { root, articles, find } from './assets/search.js';
const api=[window.toolManager,document.modelContext,navigator.modelContext].find(x=>typeof x?.registerTool==='function');
if(api){
  const install=async(name,description,param,execute)=>{
    const inputSchema={type:'object',properties:{[param]:{type:'string',maxLength:160}},required:[param],additionalProperties:false};
    const tool={name,description,inputSchema,annotations:{readOnlyHint:true},
      async execute(args){
        if(typeof args?.[param]!=='string'||args[param].length>160)return {error:'Invalid '+param};
        return execute(args[param]);
      }};
    if(api===window.toolManager)tool.naturalLanguageProperties={description,inputSchema,outputSchema:{type:'object'},annotations:tool.annotations};
    await api.registerTool(tool);
  };
  const ready=Promise.all([
    install('search_agentgate_docs','Find AgentGate guides or API symbols. Use the returned path to read the page.','query',async q=>({
      results:(await find(q,8)).map(({title,path,description})=>({title,path:path||'/',description,url:new URL(path,root).href}))
    })),
    install('read_agentgate_doc','Read current AgentGate documentation in Markdown by exact indexed path, for example docs/mcp/.','path',async input=>{
      const article=(await articles()).find(a=>a.path===input.replace(/^\//,''));
      if(!article)return {error:'Unknown article. Use search_agentgate_docs first.'};
      const url=new URL(article.path+'index.md',root);
      if(!url.href.startsWith(root.href))return {error:'Invalid article.'};
      const reply=await fetch(url,{redirect:'error'});
      return reply.ok?{url:url.href,markdown:await reply.text()}:{error:'Unable to read article.'};
    })
  ]).catch(error=>console.warn('Documentation tools unavailable',error.message));
  api.waitForToolsUntil?.(ready);
}
