import assert from 'node:assert/strict';
import { pkg } from './ui.mjs';

// Exercise the local playground's real controls with a production-shaped URL
// and an in-memory destination. The browser's network deny rule stays intact.
export async function countsBrowser(page) {
  const ready = async () => page.waitForSelector('#pg-status[data-status="ok"]');
  const sent = async n => assert.deepEqual(await page.evaluate(() => window.counts), Array(n).fill({
    url: 'https://agentgate-mentor-catalog.vercel.app/count',
    method: 'POST', body: 'playground_run', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', keepalive: true,
  }));
  await ready();
  await page.evaluate(async href => {
    const { startCounts } = await import('../assets/counts.js');
    window.counts = [];
    startCounts({
      document, location: new URL('playground/?query=private#mcp', href), navigator: {},
      fetch(url, options) {
        window.counts.push({ url, ...options });
        return Promise.reject(Error('Counter offline'));
      },
    });
  }, pkg.homepage);
  await page.click('#config');
  await page.fill('input[name=name]', 'Private company');
  await page.fill('input[name=url]', 'https://private.example');
  await page.click('#mcp');
  await ready();
  await page.evaluate(() => document.getElementById('pg-run').click());
  await ready();
  await page.fill('#pg-input', '{');
  await page.click('#pg-run');
  await page.waitForSelector('#pg-status[data-status="error"]');
  await page.selectOption('#pg-preset', '5'); // Invalid RPC arguments.
  await page.click('#pg-run');
  await page.waitForSelector('#pg-status[data-status="error"]');
  await page.selectOption('#pg-preset', '0');
  await page.click('#pg-reset');
  await ready();
  await sent(0);
  const request = JSON.parse(await page.inputValue('#pg-input'));
  request.params.arguments.query = 'private search term';
  await page.fill('#pg-input', JSON.stringify(request));
  await page.press('#pg-input', 'Control+Enter');
  await ready();
  await sent(1);
  await page.click('#compare');
  await ready();
  await sent(1);
  await page.click('#pg-run');
  await ready();
  await sent(2);
  await page.click('#a2a');
  await ready();
  await page.click('#pg-run');
  await ready();
  await sent(3);
  await page.click('#discovery');
  await ready();
  await page.click('#pg-run');
  await ready();
  await sent(4);
  await page.click('#mcp');
  await page.click('#pg-reset');
  await ready();
  await sent(4);
  console.log('PASS only explicit, successful playground runs send fixed counts without input data');
}
