// Inspect the shipped Pages artifact before any of the demo's browser modules run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { url } from './ui.mjs';

const read = path => readFileSync(new URL('./out/' + path, import.meta.url), 'utf8');
const html = read('demo/index.html');
const markdown = read('demo/catalog.md');
const demo = url('demo/');
const resolve = path => new URL(path, demo).href;

test('the playground loads the SDK bundled with this storefront build', () => {
  const script = new URL('./out/assets/playground.js', import.meta.url);
  const [, destination] = readFileSync(script, 'utf8').match(/import\('([^']+\/index\.js)'\)/) ?? [];
  assert.ok(destination);
  assert.equal(new URL(destination, script).href, new URL('./out/demo/sdks/typescript/src/index.js', import.meta.url).href);
  assert.match(readFileSync(new URL(destination, script), 'utf8'), /createAgentGateway/);
});
const attrs = tag => Object.fromEntries([...tag.matchAll(/\s([\w-]+)=["']([^"']*)["']/g)].map(([, k, v]) => [k, v]));

test('local Doctor instructions are available without bundling the CLI into the browser demo', () => {
  assert.match(read('doctor/index.md'), /doctor --stdio -- node/);
  assert.match(read('doctor/index.html'), /check-a-local-stdio-server/);
  const modules = readdirSync(new URL('./out/demo/sdks/typescript/src/', import.meta.url));
  const localOnly = new Set(['cli.js', 'starter.js', 'connect', 'doctor-cases.js']);
  assert.deepEqual(modules.filter(file => localOnly.has(file) || file.startsWith('doctor-stdio')), []);
  assert.match(read('doctor/index.html'), /--allow-tools/);
});

test('both entry guides link to the demo, which advertises static documents only', () => {
  for (const path of ['llms.txt', 'agents.md']) {
    const guide = read(path);
    for (const link of [demo, resolve('catalog.md')]) assert.ok(guide.includes('](' + link + ')'), path + ' → ' + link);
  }
  const head = html.slice(0, html.indexOf('</head>'));
  const links = [...head.matchAll(/<link\b[^>]*>/g)].map(([tag]) => attrs(tag));
  for (const [rel, file] of [['alternate', 'catalog.md'], ['ai-catalog', 'ai-catalog.json'], ['llms-txt', 'llms.txt']]) {
    const link = links.find(l => l.rel === rel && resolve(l.href) === resolve(file));
    assert.ok(link, rel);
    if (rel === 'alternate') assert.equal(link.type, 'text/markdown');
  }
  assert.ok(!links.some(l => l.rel?.split(/\s+/).includes('mcp')));
  const { entries } = JSON.parse(read('demo/ai-catalog.json'));
  assert.deepEqual(entries.map(e => [e.type, resolve(e.url)]).sort(), [
    ['text/markdown', resolve('catalog.md')], ['text/plain', resolve('llms.txt')],
  ]);
  assert.ok(entries.every(e => e.description));
  assert.match(read('demo/llms.txt'), /catalog\.md/);
  for (const text of [read('demo/llms.txt'), markdown]) assert.match(text, /read-only MCP catalog/i);
});

test('Pages distinguishes the sample card, in-tab previews and local MCP instructions', () => {
  const consolePage = read('demo/console.html');
  for (const page of [html, consolePage]) {
    assert.match(page, /<body data-browser-demo>/);
    assert.match(page, /Browser demo/);
    assert.match(page, /href="\.\/example-mcp-server-card.json" type="application\/json">Sample MCP card/);
    assert.doesNotMatch(page, /nothing is mocked|bdbrown4\.github\.io\/mcp|rel="mcp"/i);
  }
  const remote = readFileSync(new URL('../demo/hosted/origin.txt', import.meta.url), 'utf8').trim();
  for (const source of [html, consolePage]) {
    assert.ok(source.includes('href="' + remote + '/">Connect an external client'));
    assert.ok(source.includes('id="catalog-endpoint">' + remote + '/mcp</code>'));
  }
  for (const path of ['agents.md', 'llms.txt', 'demo/llms.txt', 'demo/catalog.md']) assert.ok(read(path).includes(remote + '/mcp'));
  assert.match(consolePage, /three read-only tools and fixed inventory/);
  assert.match(consolePage, /npm run showcase[\s\S]+http:\/\/localhost:8789\/mcp/);
  const card = JSON.parse(read('demo/example-mcp-server-card.json'));
  assert.equal(card.transport.url, 'https://shop.example.invalid/mcp');
  assert.deepEqual(card.tools.map(t => t.name).sort(),
    ['get_product', 'list_categories', 'restock_forecast', 'search_products']);
});

test('the static product grid, JSON-LD offers and Markdown agree on all 12 products', () => {
  const data = JSON.parse(html.match(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.hasMenu['@type'], 'Menu');
  const items = data.hasMenu.hasMenuItem;
  const cards = new Map([...html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/g)]
    .map(([, tag, body]) => [attrs(tag)['data-id'], body]));
  assert.equal(cards.size, 12);
  assert.equal(items.length, cards.size);
  assert.equal(new Set(items.map(i => i.sku)).size, items.length);
  for (const item of items) {
    const card = cards.get(item.sku);
    assert.ok(card?.includes(item.name), item.sku);
    assert.ok(item['@type'].includes('Product'));
    assert.equal(item.offers['@type'], 'Offer');
    assert.equal(item.offers.priceCurrency, 'USD');
    assert.equal(item.offers.availability, 'https://schema.org/InStock');
    const price = '$' + item.offers.price;
    const stock = item.offers.inventoryLevel.value + ' in stock';
    assert.ok(card.includes(price) && card.includes(stock), item.name + ' HTML offer');
    const line = markdown.split('\n').find(line => line.includes(item.name));
    assert.ok(line?.includes(price) && line.includes(stock), item.name + ' Markdown offer');
    const source = attrs(card.match(/<img\b[^>]*>/)[0]).src;
    assert.equal(resolve(source), item.image);
    assert.ok(item.image.startsWith(resolve('img/')), item.image);
    const photo = readFileSync(new URL('./out/demo/' + item.image.slice(demo.length), import.meta.url));
    const magic = item.image.endsWith('.png') ? '89504e470d0a1a0a' : 'ffd8ff';
    assert.ok(photo.subarray(0, 8).toString('hex').startsWith(magic), item.image);
  }
});

test('catalog filtering is declarative, with checkout requirements readable before JavaScript', () => {
  const form = html.match(/<form\b[^>]*id="catalogSearch"[^>]*>[\s\S]*?<\/form>/)?.[0];
  assert.ok(form);
  assert.match(form, /toolname="filter_catalog"/);
  assert.match(form, /tooldescription="[^"]+"/);
  assert.doesNotMatch(form, /\btoolautosubmit\b/);
  const input = attrs(form.match(/<input\b[^>]*id="search"[^>]*>/)[0]);
  assert.equal(input.name, 'query');
  assert.ok(input.toolparamdescription);
  assert.match(form, /<button\b[^>]*type="submit"/);
  const requirements = html.match(/<(\w+)\b[^>]*id="checkout-requirements"[^>]*>([\s\S]*?)<\/\1>/)?.[2];
  for (const signal of [/email/i, /review the total/i, /no real payment/i]) {
    assert.match(requirements, signal);
    assert.match(markdown, signal);
  }
});
