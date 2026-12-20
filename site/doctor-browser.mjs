import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const api = readFileSync(new URL('../demo/doctor/origin.txt',import.meta.url),'utf8').trim() + '/check';
const catalog = readFileSync(new URL('../demo/hosted/origin.txt',import.meta.url),'utf8').trim() + '/';

// These checks cannot contact a visitor's site or the hosted service. Only
// intercept Doctor's exact URL. All other network rules stay in effect.
export async function doctorBrowser(page) {
  const messages = [];
  let mode = 'ready', release;
  const stopped = new Promise(resolve=>{release=resolve});
  const serve = async route=>{
    const request = route.request();
    const headers = {'access-control-allow-origin':new URL(page.url()).origin,
      'access-control-allow-headers':'content-type','access-control-allow-methods':'POST, OPTIONS',
      'access-control-expose-headers':'retry-after'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    messages.push({method:request.method(),body:request.postDataJSON()});
    if (mode === 'waiting') await stopped;
    if (mode === 'busy') return route.fulfill({status:429,headers:{...headers,'retry-after':'15','x-agentgate-test':'mock-busy'},json:{error:'busy'}});
    const ready = mode !== 'missing';
    const json = {version:1,agentgate:'3.8.0',checkedAt:'2026-12-20T00:00:00Z',tools:ready?3:null,toolCalls:0,durationMs:906,
      assessments:{
        machineReadable:{status:ready?'pass':'warn',summary:'Linked MCP address'},
        textOnly:{status:ready?'pass':'skip',summary:'Absolute URL in Markdown'},
        connection:{status:ready?'pass':'skip',outcome:ready?'ready':'no-endpoint'},
      },
      checks:[{id:'front-door.markdown',status:ready?'pass':'fail'}]};
    return route.fulfill({json,headers});
  };
  await page.route(api,serve);
  const field=page.locator('#dr-url');
  const waitText=async (selector,part)=>page.waitForFunction(([s,t])=>document.querySelector(s)?.textContent.includes(t),[selector,part]);
  try {
    await field.fill('app.example.com/shop/');
    assert.equal(messages.length,0);
    for (const value of ['http://localhost/','owner@example.com','shop.example.com/?key=private','192.0.2.1']) {
      await field.fill(value);
      await field.press('Enter');
      await page.waitForSelector('#dr-error');
      assert.equal(messages.length,0);
    }
    await page.click('#dr-demo');
    await waitText('#dr-progress','3 of 3');
    assert.deepEqual(messages,[{method:'POST',body:{url:catalog,authorized:true}}]);
    await waitText('[data-view="connection"]','3 tools');
    await page.click('#dr-extra summary');
    await waitText('#dr-checks','Markdown negotiation');
    await page.click('#dr-copy');
    await waitText('#dr-feedback','Summary copied');
    const summary=await page.evaluate(()=>navigator.clipboard.readText());
    assert.ok(summary.includes(catalog) && summary.includes('0 tool calls'));
    const downloaded=page.waitForEvent('download');
    await page.click('#dr-download');
    const file=await downloaded;
    const report=JSON.parse(await readFile(await file.path(),'utf8'));
    assert.equal(report.url,catalog);assert.equal(report.toolCalls,0);assert.equal(report.tools,3);
    await page.setViewportSize({width:360,height:800});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    mode='missing';
    await field.fill('shop.example.com/pickup/#intro');
    assert.ok(await page.isHidden('#dr-extra'));
    await field.press('Enter');
    await waitText('#dr-progress','2 skipped');
    await waitText('[data-view="machineReadable"]','rel="mcp"');
    assert.deepEqual(messages.at(-1).body,{url:'https://shop.example.com/pickup/',authorized:true});
    await page.click('#dr-local');
    assert.equal(await page.inputValue('#target'),'https://shop.example.com/pickup/');
    await page.click('#dr-cli summary');
    mode='busy';
    await page.click('#dr-submit');
    await waitText('#dr-error','15 seconds');
    assert.ok(await page.isHidden('#dr-extra'));
    mode='waiting';
    await page.click('#dr-submit');
    await page.click('#dr-stop');
    release();
    await waitText('#dr-progress','cancelled');
    assert.ok(await page.isHidden('#dr-extra'));
  } finally {
    release();
    await page.unroute(api,serve);
    await page.setViewportSize({width:1280,height:856});
  }
  console.log('PASS explicit hosted checks, example, reports, CLI handoff, throttling and cancellation');
}
