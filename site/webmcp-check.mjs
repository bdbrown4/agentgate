// Self-contained so Playwright can run it in the page with real browser Tool objects.
export async function readWithWebMcp({win=window,timeout=5000,legacy=false}={}){
  const names=['read_agentgate_doc','search_agentgate_docs'];
  const observer=new AbortController();
  try{
    const source=typeof win.ToolSource==='function'
      ?new win.ToolSource(win,{signal:observer.signal}):null;
    const context=source?null:win.document.modelContext??win.navigator?.modelContext;
    // Before getTools, Chrome exposed discovery only to this testing interface.
    const testing=legacy&&!source&&context?.registerTool&&!context.getTools
      ?win.navigator?.modelContextTesting:null;
    if(source){
      await new Promise((resolve,reject)=>{
        function check(){
          if(names.every(name=>source.tools.some(t=>t.name===name)))finish();
        }
        function finish(error){
          clearTimeout(timer);
          source.removeEventListener('change',check);
          if(error)reject(error);else resolve();
        }
        const timer=setTimeout(()=>finish(new Error('Timed out waiting for documentation tools')),timeout);
        source.addEventListener('change',check);
        check();
      });
    }else if(testing){
      if(typeof testing.listTools!=='function'||typeof testing.executeTool!=='function'){
        throw new Error('Incomplete modelContextTesting interface');
      }
    }else if(typeof context?.getTools!=='function'||typeof context.executeTool!=='function'){
      throw new Error('WebMCP discovery unavailable. Enable the relevant browser test feature.');
    }

    const list=source?source.tools:testing?await testing.listTools():await context.getTools();
    const call=async(name,args)=>{
      const tool=(source?.tools??list).find(t=>t.name===name);
      if(!tool)throw new Error('Missing documentation tool '+name);
      if(source)return tool.execute(args);
      // Chrome before 155 expected JSON text. Decide before the call, never on rejection.
      const input=legacy?JSON.stringify(args):args;
      const result=testing?await testing.executeTool(tool.name,input):await context.executeTool(tool,input);
      return typeof result==='string'?JSON.parse(result):result;
    };
    const {results}=await call('search_agentgate_docs',{query:'GatewayOptions'});
    const {markdown}=await call('read_agentgate_doc',{path:results[0].path});
    const {error}=await call('read_agentgate_doc',{path:'unlisted/'});
    return {
      api:source?'ToolSource':testing?'navigator.modelContextTesting':
        win.document.modelContext?'document.modelContext':'navigator.modelContext',
      markdown,error,
      tools:list.map(t=>({
        name:t.name,output:t.outputSchema?.type,
        readOnly:source?t.annotations?.effectHint==='none':t.annotations?.readOnlyHint===true
      })).sort((a,b)=>a.name.localeCompare(b.name))
    };
  }finally{observer.abort()}
}
