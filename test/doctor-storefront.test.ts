import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSite, type DoctorOptions, type DoctorReport } from '../src/doctor.ts';
import { startDoctorSite } from './fixtures/doctor-site.ts';

const options: DoctorOptions = { storefront: true, disabledSurfaces: ['mcp', 'a2a', 'guides', 'llmsTxt', 'aiCatalog'] };
const alternate = '<link rel="alternate" type="text/markdown" href="./menu.md">';
const product = { '@type': ['MenuItem', 'https://schema.org/Product'], name: 'Salt & Pepper',
  offers: [{ '@type': 'Offer', priceCurrency: 'USD', price: '0.00', availability: 'https://schema.org/InStock' }] };
const script = (data: unknown) => '<script type="application/ld+json">' + JSON.stringify(data) + '</script>';
const form = '<form toolname="search" tooldescription="Find an item" action="/search"><input name="q" toolparamdescription="Query"><button>Search</button></form>';
const content = '<h1>Salt &amp; Pepper</h1><p>Before checkout, enter a receipt email.</p>' + form;
const page = (head: string, body: string) => '<html><head>' + head + '</head><body>' + body + '</body></html>';
const statuses = (report: DoctorReport) => Object.fromEntries(report.checks.filter(c => c.id.startsWith('storefront.'))
  .map(c => [c.id.slice(11), c.status]));

test('storefront is opt-in, reads HTML and one public alternate and never submits a form', async t => {
  const calls: string[] = [];
  const html = page(alternate + script({ '@context': '/context', '@graph': [product] }), content + '<img src="/photo">');
  const site = await startDoctorSite({ onRequest(req, res) {
    calls.push([req.method, req.url, req.headers.authorization ?? 'anonymous'].join(' '));
    if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    else res.writeHead(200, { 'Content-Type': 'text/markdown' }).end('# Catalog\n- Salt & Pepper');
  } });
  t.after(site.close);
  assert.deepEqual(statuses(await probeSite(site.url, { ...options, storefront: false })), {});
  assert.deepEqual(calls, ['GET / anonymous']);
  const report = await probeSite(site.url, { ...options, headers: { authorization: 'example' } });
  assert.deepEqual(calls.slice(1), ['GET / example', 'GET /menu.md anonymous']);
  assert.deepEqual(statuses(report), { catalog: 'pass', text: 'pass', offers: 'pass', markdown: 'pass', checkout: 'pass', webmcp: 'pass' });
  assert.equal(report.ok, true);
  assert.equal(site.toolCalls, 0);
  assert.doesNotMatch(JSON.stringify(report), /Salt|Pepper|receipt email/);
});

test('inert, hidden and script-only markup cannot count as plain HTML or a described form', async t => {
  const html = page('<template>' + script(product) + '</template><!--' + script(product) + '-->' +
    script([{ ...product, offers: { ...product.offers[0], price: -2 } }]),
    '<section hidden>' + content + '</section><script>' + content + '</script><div aria-hidden="true">' + content + '</div>' +
    form.replace('<input', '<input type="hidden"') + form.replace('<form', '<form toolautosubmit'));
  const site = await startDoctorSite({ onRequest(_req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  } });
  t.after(site.close);
  const report = await probeSite(site.url, options);
  assert.deepEqual(statuses(report), { catalog: 'pass', text: 'warn', offers: 'warn', markdown: 'warn', checkout: 'warn', webmcp: 'warn' });
  assert.match(report.checks.find(c => c.id === 'storefront.offers')!.observed!, /0\/1 /);
  assert.equal(report.ok, true);
});

test('bad JSON-LD and broken advertised Markdown fail without printing page data', async t => {
  let body = 'private fixture text';
  const site = await startDoctorSite({ onRequest(req, res) {
    if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html', Link: '</menu.md>; rel="alternate"; type="text/markdown"' })
      .end(page('<script type="application/ld+json">{private fixture text}</script>' + script(product), content));
    else res.writeHead(200, { 'Content-Type': 'text/markdown' }).end(body);
  } });
  t.after(site.close);
  const first = await probeSite(site.url, options);
  assert.equal(statuses(first).catalog, 'fail');
  assert.equal(statuses(first).markdown, 'warn');
  assert.doesNotMatch(JSON.stringify(first), /private fixture text/);
  body = '<!doctype html><title>Salt &amp; Pepper</title>';
  const second = await probeSite(site.url, options);
  assert.equal(statuses(second).markdown, 'fail');
  assert.equal(second.ok, false);
});

test('substrings and Markdown destinations are not product names, and duplicate form names warn', async t => {
  const shop = page(alternate + script({ ...product, name: 'Ham' }), '<h1>Champagne</h1>' + form + form);
  const site = await startDoctorSite({ onRequest(req, res) {
    if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(shop);
    else res.writeHead(200, { 'Content-Type': 'text/markdown' }).end('[Another product](/products/ham)');
  } });
  t.after(site.close);
  const result = statuses(await probeSite(site.url, options));
  assert.equal(result.text, 'warn');
  assert.equal(result.markdown, 'warn');
  assert.equal(result.webmcp, 'warn');
});

test('linked catalog follows Doctor origin and byte limits', async t => {
  let requests = 0;
  const other = await startDoctorSite({ onRequest() { requests++; } });
  t.after(other.close);
  let link = alternate.replace('./menu.md', other.url);
  const site = await startDoctorSite({ onRequest(req, res) {
    if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(page(link + script(product), content));
    else res.writeHead(200, { 'Content-Type': 'text/markdown' }).end('Salt & Pepper\n' + 'x'.repeat(5000));
  } });
  t.after(site.close);
  const report = await probeSite(site.url, options);
  assert.equal(requests, 0);
  assert.equal(statuses(report).markdown, 'fail');
  assert.ok(report.checks.some(c => c.id === 'network.origin-bound' && c.status === 'fail'));
  link = alternate;
  assert.equal(statuses(await probeSite(site.url, { ...options, maxResponseBytes: 2048 })).markdown, 'fail');
});

test('combined front door and storefront reuse a negotiated Markdown GET and retain the MCP assessment', async t => {
  let reads = 0;
  const site = await startDoctorSite({ frontDoor: true, onRequest(req) {
    if (req.url === '/' && req.method === 'GET' && req.headers.accept === 'text/markdown') reads++;
  } });
  t.after(site.close);
  const report = await probeSite(site.url, { storefront: true, frontDoor: true });
  assert.equal(reads, 1);
  assert.equal(statuses(report).catalog, 'warn');
  assert.equal(statuses(report).markdown, 'skip');
  assert.equal(report.assessments.connection.outcome, 'ready');
  assert.equal(site.toolCalls, 0);
});

test('name sampling stays bounded and ignores incomplete offers even outside the sample', async t => {
  const items = Array.from({ length: 30 }, (_, i) => ({ ...product, name: 'Sample ' + i, offers: i === 29 ? [] : product.offers }));
  const nested = '['.repeat(6000) + JSON.stringify(items) + ']'.repeat(6000);
  const site = await startDoctorSite({ onRequest(_req, res) {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(page('<script type="application/ld+json">' + nested + '</script>',
      items.slice(0, 25).map(x => x.name).join(' ')));
  } });
  t.after(site.close);
  const report = await probeSite(site.url, options);
  assert.equal(statuses(report).text, 'pass');
  assert.equal(statuses(report).offers, 'warn');
  assert.match(report.checks.find(c => c.id === 'storefront.text')!.observed!, /25\/25 /);
});
