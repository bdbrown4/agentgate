// A real browser and five real gateways. The three browser providers are test doubles.
// Never give this fixture an external address or let a fixture page fetch one.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const guide = readFileSync(new URL('../docs/native-protocols.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const snippets = [...guide.matchAll(/^```js\n([\s\S]*?)\n```$/gm)];
assert.equal(snippets.length, 1, 'Expected the browser module in the protocol guide');
const { chromium } = createRequire(new URL('../site/package.json', import.meta.url))('playwright');
const chrome = process.platform === 'win32' || process.env.AGENTGATE_DOCS_CHROME === '1';
const browser = await chromium.launch({ channel: chrome ? 'chrome' : undefined });
try {
  assert.ok(process.argv.length > 2, 'Expected a local example address');
  for (const pair of process.argv.slice(2)) {
    const [language, origin] = pair.split('=');
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const context = await browser.newContext({serviceWorkers: 'block'});
    try {
      const page = await context.newPage();
      const errors = [], requests = [];
      page.on('pageerror', err => errors.push(err.message));
      page.setDefaultTimeout(10000);
      await context.addCookies([{name: 'unrelated', value: 'cookie-must-stay-local', url: origin}]);
      await context.route('**/*', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin || !['/', '/webmcp.mjs', '/webmcp.js', '/mcp'].includes(url.pathname)) {
          errors.push('Unexpected destination');
          return route.abort();
        }
        requests.push(url.pathname);
        if (url.pathname === '/mcp') {
          const headers = await req.allHeaders();
          const rpc = req.postDataJSON();
          if (req.method() !== 'POST' || headers.cookie || headers.authorization || headers['x-api-key'] ||
              headers.accept !== 'application/json, text/event-stream' || rpc.method !== 'tools/call' ||
              rpc.params?.name !== 'quote_cart') {
            errors.push('Unexpected MCP request');
            return route.abort();
          }
        }
        return route.continue();
      });
      await page.goto(origin);
      const results = await page.evaluate(async () => {
        const check = (condition, reason) => { if (!condition) throw Error(reason); };
        const { webMcpManager, loadWebMcp } = await import('/webmcp.mjs');
        const providers = [[window, 'toolManager'], [document, 'modelContext'], [navigator, 'modelContext']];
        const set = (index, value) => Object.defineProperty(providers[index][0], providers[index][1], {
          configurable: true, value,
        });
        providers.forEach((_, i) => set(i, undefined));
        const tab = new AbortController();
        await loadWebMcp({signal: tab.signal});
        check(!document.querySelector('script[data-agentgate-managed]'), 'No provider should mean no script');
        const quotes = [];
        for (const mode of [0, 1, 2]) {
          let waited = false;
          const tools = new Map();
          const manager = {
            registerTool(tool, {signal}) {
              check(!tools.has(tool.name), 'Duplicate tool');
              tools.set(tool.name, tool);
              if (mode === 0) signal.addEventListener('abort', () => tools.delete(tool.name), {once:true});
            },
            unregisterTool(name) { tools.delete(name); },
            waitForToolsUntil(ready) { waited = true; void ready; },
          };
          providers.forEach((_, i) => set(i, i < mode ? undefined : i === mode ? manager : {
            registerTool() { throw Error('Wrong manager'); },
          }));
          check(webMcpManager() === manager, 'Manager precedence');
          const lifecycle = new AbortController();
          let refused = false;
          try { await loadWebMcp({signal: lifecycle.signal, src:'https://other.invalid/webmcp.js'}); }
          catch { refused = true; }
          check(refused, 'Cross-origin classic script');
          await loadWebMcp({
            signal: lifecycle.signal, allow: ['quote_cart', 'stock'],
            async extend(bridge) {
              check(bridge.has('quote_cart') && !bridge.has('stock'), 'Anonymous tool boundary');
              let denied = false;
              try { await bridge.call('stock', {}); } catch { denied = true; }
              check(denied, 'Scoped call must be refused locally');
              await bridge.register({name:'open_cart',description:'Current tab only',inputSchema:{type:'object'}},
                () => ({quantity:2}));
            },
          });
          check(waited && tools.size === 2, 'Managed registration');
          const tool = tools.get('quote_cart');
          check(tool.title === 'Quote a basket' && tool.annotations.readOnlyHint, 'Public title and read hint');
          check(mode !== 0 || tool.naturalLanguageProperties.outputSchema.type === 'object', 'Output schema');
          check((await tools.get('open_cart').execute({})).quantity === 2, 'Page extension');
          const result = await tool.execute({quantity:2, sliced:true});
          quotes.push([result.totalCents, result.currency, result.sliced]);
          lifecycle.abort();
          check(!tools.size && !document.querySelector('script[data-agentgate-managed]'), 'Page cleanup');
          let cancelled = false;
          try { await tool.execute({quantity:1}); } catch (e) { cancelled = e.name === 'AbortError'; }
          check(cancelled, 'Retired call did not abort');
          const blank = new AbortController();
          await loadWebMcp({signal:blank.signal, allow:[]});
          check(!tools.size, 'Empty allowlist');
          blank.abort();
        }
        return quotes;
      });
      // Run the exact module from the public walkthrough on a fresh load of the local example.
      await page.reload();
      await page.evaluate(() => {
        const tools = new Map();
        window.guideTools = tools;
        Object.defineProperty(window, 'toolManager', {configurable: true, value: {
          registerTool(tool, {signal}) {
            if (tools.has(tool.name)) throw Error('duplicate registration');
            tools.set(tool.name, tool);
            signal.addEventListener('abort', () => tools.delete(tool.name), {once:true});
          },
        }});
      });
      await page.addScriptTag({type: 'module', content: snippets[0][1] + '\nwindow.guideReady = true;'});
      await page.waitForFunction(() => window.guideReady);
      const walkthrough = await page.evaluate(async () => {
        const names = [...window.guideTools.keys()].sort();
        const draft = await window.guideTools.get('get_draft').execute({});
        window.dispatchEvent(new Event('pagehide'));
        return {names, draft, left:window.guideTools.size};
      });
      assert.deepEqual(walkthrough, {names:['get_draft', 'quote_cart'], draft:{quantity:2}, left:0});
      assert.deepEqual(errors, []);
      assert.deepEqual(results, Array(3).fill([2000, 'USD', true]));
      assert.equal(requests.filter(path => path === '/mcp').length, 3);
      assert.equal(requests.filter(path => path === '/webmcp.js').length, 7);
      console.log('PASS', language, 'served WebMCP loader and bridge, three provider APIs, scoped tool isolation, safe quotes, abort, guide module and cleanup');
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
