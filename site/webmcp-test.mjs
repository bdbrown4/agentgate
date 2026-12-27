import test from 'node:test';
import assert from 'node:assert/strict';
import { readWithWebMcp } from './webmcp-check.mjs';

function docsTools(){
  return [
    {name:'search_agentgate_docs',execute:({query})=>({results:[{path:query+'/'}]})},
    {name:'read_agentgate_doc',execute:({path})=>path==='GatewayOptions/'?{markdown:'# GatewayOptions'}:{error:'Unknown article'}}
  ].map(tool=>({...tool,annotations:{effectHint:'none',readOnlyHint:true},outputSchema:{type:'object'}}));
}

test('ToolSource reads the initial list and handles later arrivals',async()=>{
  for(const late of [false,true]){
    let signal;
    const win={document:{},ToolSource:class extends EventTarget{
      constructor(target,options){
        super();
        assert.equal(target,win);
        signal=options.signal;
        this.tools=late?[]:docsTools();
        if(late)queueMicrotask(()=>{
          this.tools=docsTools().slice(0,1);
          this.dispatchEvent(new Event('change'));
          this.tools=docsTools();
          this.dispatchEvent(new Event('change'));
        });
      }
    }};
    const answer=await readWithWebMcp({win});
    assert.equal(signal.aborted,true);
    assert.equal(answer.api,'ToolSource');
    assert.equal(answer.markdown,'# GatewayOptions');
    assert.equal(answer.error,'Unknown article');
    assert.ok(answer.tools.every(t=>t.readOnly&&t.output==='object'));
  }
});

test('ToolSource cancellation cleans up a missing registration and never retries a rejected tool',async()=>{
  for(const missing of [false,true]){
    let signal,calls=0,fallback=0;
    const win={
      document:{modelContext:{getTools(){fallback++},executeTool(){fallback++}}},
      ToolSource:class extends EventTarget{
        constructor(_,options){
          super();
          signal=options.signal;
          this.tools=missing?[]:docsTools();
          if(!missing)this.tools[0].execute=async()=>{calls++;throw new Error('Tool refused')};
        }
      }
    };
    await assert.rejects(readWithWebMcp({win,timeout:25}),missing?/Timed out/:/Tool refused/);
    assert.equal(signal.aborted,true);
    assert.equal(calls,missing?0:1);
    assert.equal(fallback,0);
  }
});

test('the first preview exposes names and JSON text through the testing interface only',async()=>{
  const tools=docsTools();
  const win={document:{},navigator:{
    modelContext:{registerTool(){}},
    modelContextTesting:{
      listTools:()=>tools.map(({name})=>({name})),
      executeTool:(name,input)=>JSON.stringify(tools.find(t=>t.name===name).execute(JSON.parse(input)))
    }
  }};
  const answer=await readWithWebMcp({win,legacy:true});
  assert.equal(answer.api,'navigator.modelContextTesting');
  assert.equal(answer.markdown,'# GatewayOptions');
  assert.equal(answer.error,'Unknown article');
  await assert.rejects(readWithWebMcp({win}),/discovery unavailable/);
});

test('early modelContext calls encode the input before dispatch and run once',async()=>{
  for(const owner of ['navigator','document']){
    const tools=docsTools();
    const win={document:{},navigator:{}};
    const calls=[];
    win[owner].modelContext={
      async getTools(){return tools},
      async executeTool(tool,input){
        calls.push(tool.name);
        assert.equal(typeof input,'string');
        return JSON.stringify(tool.execute(JSON.parse(input)));
      }
    };
    const answer=await readWithWebMcp({win,legacy:true});
    assert.equal(answer.api,owner+'.modelContext');
    assert.equal(answer.markdown,'# GatewayOptions');
    assert.deepEqual(calls,['search_agentgate_docs','read_agentgate_doc','read_agentgate_doc']);
  }
});

test('document.modelContext receives native tool handles and supports JSON text or objects',async()=>{
  for(const asText of [true,false]){
    const tools=docsTools();
    const win={document:{modelContext:{
      async getTools(){return tools},
      async executeTool(tool,input){
        assert.ok(tools.includes(tool));
        const answer=tool.execute(input);
        return asText?JSON.stringify(answer):answer;
      }
    }}};
    const answer=await readWithWebMcp({win});
    assert.equal(answer.api,'document.modelContext');
    assert.equal(answer.markdown,'# GatewayOptions');
    assert.equal(answer.error,'Unknown article');
    assert.ok(answer.tools.every(t=>t.readOnly));
  }
  await assert.rejects(readWithWebMcp({win:{document:{}}}),/discovery unavailable/);
});
