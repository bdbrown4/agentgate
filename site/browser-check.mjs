import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { base, build, pkg, version } from './ui.mjs';
import { serve } from './server.mjs';
import { doctorBrowser } from './doctor-browser.mjs';
import { countsBrowser } from './counts-browser.mjs';
import { readWithWebMcp } from './webmcp-check.mjs';

const v2=process.argv.includes('--native-v2');
const legacy=process.argv.includes('--native-legacy');
const native=v2||legacy||process.argv.includes('--native');
if([v2,legacy,process.argv.includes('--native')].filter(Boolean).length>1)throw Error('Choose one WebMCP test mode');
const executablePath=process.env.AGENTGATE_DOCS_CHROME_PATH;

const live=process.argv.includes('--live');
const preview=process.argv.includes('--preview');
const local=live?null:await serve(), origin=local?.url??pkg.homepage;
let browser;
try{
  browser=await chromium.launch({
    ...(executablePath?{executablePath,chromiumSandbox:true}:
      {channel:process.platform==='win32'||process.env.AGENTGATE_DOCS_CHROME==='1'?'chrome':undefined}),
    args:native?['--disable-background-networking','--enable-blink-features='+(v2?'WebMCPv2':'WebMCP'),
      ...(legacy?['--enable-features=WebMCPTesting']:[])]:[]
  });
  const context=await browser.newContext({viewport:{width:1280,height:856},serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});
  const page=await context.newPage();
  page.setDefaultTimeout(live?20000:8500);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('response',r=>{
    if(r.status()===429 && r.headers()['x-agentgate-test']==='mock-busy')return;
    if(r.status()>=400)errors.push(r.status()+' '+r.url());
  });
  await page.route('**/*',r=>{
    const {origin:host}=new URL(r.request().url());
    if(host===new URL(origin).origin&&r.request().method()==='GET')return r.continue();
    errors.push('Unexpected network request '+r.request().method()+' '+r.request().url().split('?')[0]);
    return r.abort();
  });
  const open=async path=>{
    const r=await page.goto(origin+path,{waitUntil:'load'});
    assert.equal(r.status(),200,path);
    await page.evaluate(()=>document.fonts.ready);
  };
  const fit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'page overflow '+page.url());
  const click=s=>page.locator(s).first().click();
  const has=async(s,t)=>page.waitForFunction(([s,t])=>document.querySelector(s)?.textContent.includes(t),[s,t]);
  const clipboard=()=>page.evaluate(()=>navigator.clipboard.readText());
  const copied=async text=>{await page.waitForFunction(()=>document.querySelector('#toast')?.classList.contains('visible'));assert.ok((await clipboard()).includes(text),'clipboard '+text)};
  if(preview){
    if(live)throw Error('Preview is a local build step');
    await page.setViewportSize({width:1200,height:630});
    await open('');
    await page.addStyleTag({content:`.top,.release,.ctas,.facts,.explore,.sample,.diagnosis,.foot{display:none}
    .hero{height:630px;padding:0;width:1060px;grid-template-columns:1fr 1.1fr}
    .intro h1{font-size:75px;margin:33px 0 25px}.intro p{font-size:20px;max-width:447px}
    .intro .brand{font-size:33px;letter-spacing:-1.6px}.intro .brand svg{width:44px;height:44px}
    .intro .languages{margin-top:29px;gap:12px;font-size:19px;color:var(--warm)}
    .copy{display:none}.diagram{margin-right:-6%}.node{font-size:15px}`});
    await page.evaluate(()=>document.querySelector('.intro').prepend(document.querySelector('.top .brand').cloneNode(true)));
    await page.screenshot({path:fileURLToPath(new URL('assets/share.png',import.meta.url)),animations:'disabled'});
    console.log('Rendered 1200 × 630 link preview');
  } else {
    await open('');await fit();
    await has('.release',build.released?version:'Preview');
    assert.deepEqual(await page.locator('.languages a').allTextContents(),['TypeScript','Python','.NET','Go','Rust']);
    await click('.languages a[href$="#net"]');
    await page.waitForURL('**/docs/languages/#net');
    await has('h2#net','.NET');
    await open('');
    await click('.sample .install .copy');await copied('npm install '+pkg.name);
    await page.evaluate(()=>window.scrollTo(0,0));
    for(const node of await page.locator('.node').all()){
      await node.click();
      assert.equal(await page.locator('.node-detail:visible a').count(),1);
      await page.keyboard.press('Escape');
    }
    await click('.theme');
    await page.keyboard.press('Control+k');
    for (const language of ['TypeScript','python','dotnet','C#','go','Golang','Rust']) {
      await page.fill('#query',language);
      await has('#match-0 b','Choose your language');
      await page.fill('#query',language+' doctor');
      await has('#match-0 b',language==='TypeScript'?'AgentGate Doctor':'Native Doctor');
    }
    await page.fill('#query','createAgentGateway');
    await has('#match-0 b','createAgentGateway');
    await page.keyboard.press('Enter');
    await page.waitForURL('**/reference/core/createAgentGateway/');
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await click('.right [data-markdown]');await copied('# createAgentGateway');
    await click('.theme');
    console.log('PASS homepage, diagram, keyboard search, theme persistence and clipboard');
    await open('docs/quickstart/');
    await click('.snippet .copy');await copied('npm install '+pkg.name);
    if(await page.locator('.version option').count()>1){
      await page.selectOption('.version select',{index:1});
      await page.waitForURL('**/v/*/',{waitUntil:'load'});
      await page.waitForSelector('.archived');
      await page.selectOption('.version select',{index:0});
      await page.waitForURL(origin+'docs/',{waitUntil:'load'});
    }
    await open('docs/release-review/');await fit();
    await has('main','agentgate baseline compare');
    await has('main','governance diff');
    await has('main','inventory.plan()');
    await open('doctor/');
    await doctorBrowser(page);
    await click('#dr-cli summary');
    const command=()=>page.locator('.doc-cmd code').innerText();
    const doctor='npx '+pkg.name+' doctor ';
    assert.ok(await page.isVisible('#doctor-sample'));
    await has('#doctor-sample','Sample report');await has('#doctor-sample','0 tool calls');
    await page.fill('#target','docs.example');
    await click('#json');await has('.doc-cmd','https://docs.example/ --front-door --json');
    await page.fill('#target','docs.example/project/#intro');
    await page.check('#domain-root');
    await page.fill('#registry-name','com.example/storefront');
    await has('#target-preview','https://docs.example/project/');
    await has('#target-preview','Domain root · https://docs.example/');
    const options=' --front-door --domain-root --registry com.example/storefront --json';
    assert.equal(await command(),doctor+'https://docs.example/project/'+options);
    await click('#demo-preset');
    assert.equal(await command(),doctor+pkg.homepage+'demo/ --storefront --disable mcp,a2a,guides');
    assert.ok(await page.isVisible('#demo-note'));
    await click('#demo-preset');
    assert.equal(await command(),doctor+'https://docs.example/project/'+options);
    await click('#demo-preset');
    await page.fill('#target',pkg.homepage);
    assert.equal(await command(),doctor+pkg.homepage+options);
    assert.ok(await page.isHidden('#demo-note'));
    await page.fill('#registry-name','com.example/storefront --header private');
    assert.ok(await page.isVisible('.invalid'));
    assert.equal(await page.isVisible('.doc-cmd'),false);
    await page.fill('#registry-name','');await page.uncheck('#domain-root');
    await page.uncheck('#front');await page.check('#storefront');
    await page.fill('#target',pkg.homepage+'demo/');
    assert.equal(await command(),doctor+pkg.homepage+'demo/ --storefront --json');
    await page.fill('#target','https://user@example.com/?token=example');assert.ok(await page.isVisible('.invalid'));
    assert.equal(await page.isVisible('.doc-cmd'),false);
    console.log('PASS guides, version switching and private Doctor CLI builder');

    await open('playground/');
    if (!live) await countsBrowser(page);
    await has('#pg-code','structuredContent');await click('#pg-run');await has('#pg-code','priceCents');
    await click('#a2a');await has('#pg-code','parts');
    await click('#discovery');await has('#pg-code','entries');
    await click('#compare');await has('#pg-stats','bytes');
    await click('#config');await page.fill('input[name=tool]','find_mugs');await has('#pg-code','find_mugs');
    await click('#mcp');await has('#pg-code','structuredContent');
    console.log('PASS local SDK execution, A2A, discovery previews, byte comparison and configuration');
    for(const width of [320,390,768,1024,1440]){
      await page.setViewportSize({width,height:848});
      for(const path of ['', 'docs/mcp/','docs/languages/','docs/connect/','docs/native-doctor/','docs/protocol-adoption/','reference/core/GatewayOptions/','doctor/','playground/#compare']){
        await open(path);await fit();
        if(width===390&&path==='docs/mcp/'){
          await click('.side-btn');assert.ok(await page.isVisible('.sidebar'));await click('.side-btn');
          await click('.mobile');assert.ok(await page.isVisible('.drawer'));await click('.mobile');
        }
      }
    }
    console.log('PASS no page overflow at five viewport widths, mobile menu and sidebar');
    for(const width of [320,1440]){
      await page.setViewportSize({width,height:848});
      for(const guide of ['language-reference','native-configuration']){
        await open('docs/'+guide+'/');
        const selects=page.locator('.sdk-view select');
        assert.ok(await selects.count()>=4,guide+' comparison tables');
        const target=selects.nth(2);
        await target.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        const all=['TypeScript','Python','.NET','Go','Rust'];
        const text=await page.locator('.sdk-columns td code').allTextContents();
        const cases=[['all',all]];
        for(let i=0;i<all.length;i++)for(let j=i+1;j<all.length;j++){
          cases.unshift([i+'-'+j,[all[i],all[j]]]);
        }
        assert.equal(await target.locator('option').count(),11);
        for(const [name,visible] of cases){
          const before=(await target.boundingBox()).y;
          await target.selectOption({value:name});
          const after=(await target.boundingBox()).y;
          assert.ok(Math.abs(after-before)<3,guide+' comparison moved the active selector');
          const rows=await page.locator('.sdk-columns').evaluateAll(tables=>tables.map(table=>({
            cols:[...table.tHead.rows[0].cells].filter(c=>!c.hidden).map(c=>c.textContent.trim()),
            overflow:table.parentElement.scrollWidth-table.parentElement.clientWidth,
            clipped:[...table.querySelectorAll('td:not([hidden])')].some(c=>c.scrollWidth>c.clientWidth+1),
          })));
          for(const row of rows){
            assert.deepEqual(row.cols,visible);
            if(name!=='all'||width===1440)assert.ok(row.overflow<=1&&!row.clipped,guide+' clipped at '+width);
          }
          assert.deepEqual(await selects.evaluateAll(els=>[...new Set(els.map(el=>el.value))]),[name]);
          await fit();
        }
        assert.deepEqual(await page.locator('.sdk-columns td code').allTextContents(),text);
      }
    }
    console.log('PASS narrow and wide SDK comparisons, synchronized language selection and intact code');
    await page.setViewportSize({width:1440,height:848});
    await open('demo/');
    await has('#grid','Kosher Salt');
    await page.waitForSelector('#chips button');
    const remoteUrl=await page.locator('#catalog-endpoint').innerText();
    assert.match(remoteUrl,/^https:\/\/[a-z0-9.-]+\/mcp$/);
    await click('#copy-catalog');
    await has('#catalog-copy-status','copied');
    assert.equal(await clipboard(),remoteUrl);
    assert.ok(await page.isVisible('#checkout-requirements'));
    assert.equal(await page.locator('#catalogSearch').getAttribute('toolname'),'filter_catalog');
    const photos=page.locator('#grid article.product img');
    assert.equal(await photos.count(),12);
    await photos.last().scrollIntoViewIfNeeded();
    await page.waitForFunction(()=>[...document.querySelectorAll('#grid article.product img')].every(img=>img.complete));
    const decoded=await photos.evaluateAll(images=>Promise.all(images.map(async img=>{
      await img.decode();
      return img.naturalWidth>0&&img.naturalHeight>0&&img.width>0&&img.height>0;
    })));
    assert.equal(decoded.filter(Boolean).length,12);
    await page.fill('#search','Smoked Paprika');
    await click('#catalogSearch button[type=submit]');
    await has('#grid','Smoked Paprika');
    assert.equal(await page.locator('#grid article.product').count(),1);
    await page.fill('#search','');
    await has('#grid','Kosher Salt');
    assert.equal(await page.locator('#grid article.product').count(),12);
    assert.equal(await page.locator('#cartCount').innerText(),'0');
    assert.equal(page.url(),origin+'demo/');
    console.log('PASS demo images decode, checkout requirements are visible and search filters and clears in place');
    await page.setViewportSize({width:390,height:844});
    await fit();
    await page.evaluate(()=>window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'}));
    assert.ok(await page.evaluate(()=>document.querySelector('.footer .powered').getBoundingClientRect().bottom
      < document.querySelector('#chatFab').getBoundingClientRect().top),'Chat button covers the shop footer');
    await click('#chatFab');
    const askShop=async text=>{await page.fill('#chatInput',text);await page.press('#chatInput','Enter')};
    await askShop('Do you have olive oil?');
    await has('#chatLog','Extra Virgin Olive Oil');
    await askShop('Can I get a quote?');
    await has('#chatLog .msg:last-child','$12.99');
    await click('#chatLog a.quote-link');
    await has('#quoteItems','1 × Extra Virgin Olive Oil');
    assert.equal(await page.inputValue('#toolSelect'),'create_quote');
    assert.deepEqual(JSON.parse(await page.inputValue('#toolArgs')),{items:[{id:'olive-oil',qty:1}]});
    await has('#toolOut','Waiting for you');
    await fit();
    if(!live){
      await page.fill('#toolArgs',JSON.stringify({items:[{id:'olive-oil',qty:2}]}));
      await has('#quoteItems','2 × Extra Virgin Olive Oil');
      await click('#toolRun');
      await has('#toolOut','$25.98');
      await open('demo/console.html?tool=create_quote&items=salt:1,unknown:2#mcp');
      await has('#quoteItems','Add a catalog item');
      assert.ok(await page.isDisabled('#toolRun'));
      assert.deepEqual(JSON.parse(await page.inputValue('#toolArgs')),{items:[]});
    }
    await open('demo/console.html?document=.well-known/mcp-server-card.json#discovery');
    await has('#discoveryOut','https://shop.example.invalid/mcp');
    await has('#connect','http://localhost:8789/mcp');
    assert.equal(await page.locator('#catalog-endpoint').innerText(),remoteUrl);
    await click('#copy-catalog');
    await has('#catalog-copy-status','copied');
    assert.equal(await clipboard(),remoteUrl);
    await fit();
    await page.setViewportSize({width:1280,height:856});
    await fit();
    console.log('PASS in-tab MCP, local connection instructions and editable quote handoff');
    await open('demo/');
    await click('a[href*="document=.well-known/ai-catalog"]');
    await has('#discoveryOut','entries');
    await open('console.html');await page.waitForURL('**/demo/console.html');
    await has('#stats','MCP tools');
    await open('demo/checkout.html');
    assert.equal(await page.locator('script[data-local-checkout]').count(),1);
    await has('#quoteTotal','$12.99');
    assert.equal(await page.isDisabled('#payBtn'),true);
    if(!live){
      await click('#consent');
      await click('#payBtn');
      await has('#statusTitle','Payment complete');
      await page.waitForSelector('#historyBody tr');
      assert.equal(await page.locator('#historyBody tr').count(),1);
    }
    console.log('PASS relocated storefront, discovery viewer, old console URL and isolated checkout');
    if(native){
      await open('docs/');
      const answer=await page.evaluate(readWithWebMcp,{legacy});
      if(legacy)assert.ok(['navigator.modelContextTesting','navigator.modelContext','document.modelContext'].includes(answer.api));
      else assert.equal(answer.api,v2?'ToolSource':'document.modelContext');
      assert.deepEqual(answer.tools.map(t=>t.name),['read_agentgate_doc','search_agentgate_docs']);
      if(answer.api!=='navigator.modelContextTesting')assert.ok(answer.tools.every(t=>t.readOnly));
      if(!legacy)assert.ok(answer.tools.every(t=>t.output==='object'));
      assert.match(answer.markdown,/^# GatewayOptions/);
      assert.match(answer.error,/Unknown article/);
      console.log('PASS native WebMCP search, reading, metadata and indexed-path limit via '+answer.api);
    }else{
      await page.addInitScript(()=>{
        window.tools=[];
        Object.defineProperty(window,'toolManager',{value:{
          registerTool(t){window.tools.push(t)},
          waitForToolsUntil(p){window.toolsReady=p}
        }});
      });
      await open('docs/');
      const answer=await page.evaluate(async()=>{
        if(!window.toolsReady)throw new Error('Missing WebMCP readiness signal');
        await window.toolsReady;
        const [search,read]=window.tools;
        const {results}=await search.execute({query:'GatewayOptions'});
        const {markdown}=await read.execute({path:results[0].path});
        const {error}=await read.execute({path:'unlisted/'});
        return {markdown,error,metadata:window.tools.map(t=>({
          name:t.name,read:t.annotations.readOnlyHint,effect:t.naturalLanguageProperties.annotations.effectHint,
          output:t.outputSchema.properties,shared:t.outputSchema===t.naturalLanguageProperties.outputSchema
        }))};
      });
      assert.match(answer.markdown,/^# GatewayOptions/);
      assert.match(answer.error,/Unknown article/);
      assert.deepEqual(answer.metadata.map(t=>t.name),['search_agentgate_docs','read_agentgate_doc']);
      assert.ok(answer.metadata.every(t=>t.read===true&&t.effect==='none'&&t.shared&&t.output.error.type==='string'));
      assert.equal(answer.metadata[0].output.results.type,'array');
      assert.equal(answer.metadata[1].output.markdown.type,'string');
      console.log('PASS WebMCP tool contracts, metadata, readiness and indexed-path limit');
    }
    assert.deepEqual(errors,[]);
    console.log('Verified '+origin+' v'+version+' in '+browser.version());
  }
}finally{await browser?.close();local?.server.close()}
