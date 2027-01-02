// The quickstart simulation uses an ephemeral loopback port. No example
// needs real credentials, a deployed site or a separate package installation.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { guidePages } from './guides.mjs';
import { simulateGateway } from '../sdks/typescript/src/cli.ts';

const pages = guidePages(fileURLToPath(new URL('../', import.meta.url)));
const sources = new Map();
const src = (file) => new URL('../sdks/typescript/src/' + file + '.ts', import.meta.url).href;
const moduleFor = {
  '@bdbrown4/agentgate': src('index'),
  '@bdbrown4/agentgate/markdown': src('markdown'),
  '@bdbrown4/agentgate/webmcp': src('webmcp'),
  '@bdbrown4/agentgate/efficiency': src('efficiency'),
  '@bdbrown4/agentgate/next': src('adapters/next'),
};

for (const { path, title, markdown } of pages) {
  assert.equal(markdown.split('\n')[0], '# ' + title);
  const blocks = {};
  for (const [, language, code] of markdown.matchAll(/^```(\w+)\n([\s\S]*?)^```/gm)) {
    let value = code;
    if (language === 'json') value = JSON.parse(code);
    if (language === 'ts' || language === 'tsx') {
      const result = ts.transpileModule(code, {
        fileName: 'example.' + language, reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
      });
      assert.equal(result.diagnostics.length, 0, path + ' has invalid code');
      value = result.outputText;
    }
    (blocks[language] ??= []).push(value);
  }
  sources.set(path, blocks);
}
const guide = (name) => sources.get('docs/' + name + '/');
const example = (name) => sources.get('examples/' + name + '/');
const url = (code) => {
  const source = code.replace(/from ['"]([^'"]+)['"]/g, (_, name) => 'from ' + JSON.stringify(moduleFor[name] ?? name));
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
};
const run = (source) => import(url(source));
moduleFor['./agentgate.config.ts'] = url(guide('quickstart').ts[0]);
const { gateway } = await import(moduleFor['./agentgate.config.ts']);
const origin = 'http://127.0.0.1:3000';
const json = async (server, path, data, headers = {}) => {
  const res = await server.handle(new Request(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(data),
  }));
  assert.equal(res.status, 200, path);
  return res.json();
};
const rpc = (server, method, params = {}, headers) =>
  json(server, '/mcp', { jsonrpc: '2.0', id: 2, method, params }, headers);
const get = (server, path) => server.handle(new Request(origin + path));
const hours = await rpc(gateway, 'tools/call', { name: 'get_hours', arguments: { day: 'Saturday' } });
assert.deepEqual(hours, guide('quickstart').json[0]);
const simulation = [];
assert.equal(await simulateGateway(gateway, { write: line => simulation.push(line) }), 0);
assert.match(simulation.join(''), /ok +MCP tools\/call get_hours .*Saturday 09:00/);
assert.match(simulation.join(''), /skip +A2A/);
assert.doesNotMatch(simulation.join(''), /FAIL|warn |A2A message\/send/);
assert.equal((await rpc(gateway, 'tools/list')).result.tools[0].name, 'get_hours');
assert.equal((await get(gateway, '/.well-known/ai-catalog.json')).status, 200);
assert.equal((await get(gateway, '/a2a')).status, 404);

const resources = (await run(guide('concepts').ts[0])).gateway;
const read = await rpc(resources, 'resources/read', { uri: 'library://harbor/visiting' });
assert.match(read.result.contents[0].text, /card/);
assert.equal((await rpc(resources, 'prompts/get', { name: 'plan_visit' })).result.messages[0].role, 'user');
const { homepage } = await run(guide('discovery').ts[0]);
const page = await homepage(new Request(origin));
assert.match(page.headers.get('link'), /ai-catalog/);
const discoveryHtml = await page.text();
assert.match(discoveryHtml, /rel="mcp"/);
const discoveryBody = discoveryHtml.match(/<body\b[^>]*>(.*?)<\/body>/s)?.[1] ?? '';
const bodyLinks = Array.from(discoveryBody.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g),
  ([, href]) => new URL(href, origin).href);
for (const path of ['/mcp', '/.well-known/mcp-server-card.json']) {
  assert.ok(bodyLinks.includes(origin + path), 'Missing discovery guide body link to ' + path);
}
assert.equal((await get(gateway, '/.well-known/mcp-server-card.json')).status, 200);
const md = await homepage(new Request(origin, { headers: { accept: 'text/markdown' } }));
assert.match(md.headers.get('vary'), /Accept/);
assert.match(await md.text(), /Harbor Library/);

const client = guide('mcp');
const existingFetch = globalThis.fetch;
try {
  // Keep the standalone HTTP client exactly as printed, but dispatch locally.
  globalThis.fetch = async (address, init) => {
    assert.equal(address, origin + '/mcp');
    return gateway.handle(new Request(address, init));
  };
  const { result } = await run(client.js[0] + '\nexport {result};');
  assert.equal(result.structuredContent.close, '16:00');
} finally {
  globalThis.fetch = existingFetch;
}
assert.equal((await json(gateway, '/mcp', client.json[0])).result.protocolVersion, '2025-11-25');

const { mountVisitPage } = await run(guide('webmcp').ts[0]);
mountVisitPage(() => 'Harbor')();
const a2a = guide('a2a');
const agent = (await run(a2a.ts[0])).gateway;
const reply = await json(agent, '/a2a', a2a.json[0], { 'A2A-Version': '1.0' });
assert.deepEqual(reply.result.message.parts, a2a.json[1]);
const unhandled = structuredClone(a2a.json[0]);
unhandled.params.message.parts[0].text = 'Can you reserve a room?';
const advice = await json(agent, '/a2a', unhandled, { 'A2A-Version': '1.0' });
assert.match(advice.result.message.parts[0].data.error, /borrow/);

const auth = guide('authentication');
const key = crypto.randomUUID();
const headers = { Authorization: 'Bearer ' + key };
const staff = (await run(auth.ts[0].replace('process.env.LIBRARY_STAFF_KEY', JSON.stringify(key)))).gateway;
const desk = { name: 'desk_queue', arguments: {} };
assert.equal((await rpc(staff, 'tools/list')).result.tools.length, 1);
assert.deepEqual((await rpc(staff, 'tools/call', desk)).error, { code: -32602, message: 'Unknown tool: desk_queue' });
assert.equal((await rpc(staff, 'tools/list', {}, headers)).result.tools.length, 2);
assert.equal((await rpc(staff, 'tools/call', desk, headers)).result.structuredContent.waiting, 3);
assert.equal((await run(auth.ts[1])).auth.authenticators.length, 1);
const { delegatedAuth } = await run(auth.ts[2]);
const delegated = delegatedAuth(async () => ({ accountId: 'member:7' }), key);
const { createAgentGateway } = await import(src('index'));
const delegatedGateway = createAgentGateway({ site: { name: 'Library', url: 'https://library.example' }, auth: delegated });
assert.deepEqual(delegatedGateway.oauth.supportedScopes(), ['desk:read']);
const oauth = delegated.oauth;
assert.deepEqual(await oauth.onAuthorize({ scopes: ['desk:read'] }), { subject: 'member:7', scopes: ['desk:read'] });
assert.equal(await oauth.onAuthorize({ scopes: ['library:admin'] }), false);

moduleFor['./handle.ts'] = url(guide('fetch').ts[0]);
await run(guide('fetch').ts[1]);
const next = guide('next');
moduleFor['../../../agentgate.config'] = url(
  guide('quickstart').ts[0].split('export const gateway')[0] +
  next.ts[0].replace('process.env.LIBRARY_PUBLIC_ORIGIN', 'undefined')
);
const routes = await run(next.ts[1]);
assert.equal((await routes.HEAD(new Request('http://localhost:3000/agent/agents.md', { method: 'HEAD' }))).status, 200);
const card = await routes.GET(new Request('http://localhost:3000/agent/mcp/server-card'));
assert.equal((await card.json()).remotes[0].url, 'http://localhost:3000/agent/mcp');

const catalog = example('catalog');
const books = (await run(catalog.ts[0])).gateway;
const compact = await json(books, '/mcp', catalog.json[0]);
assert.deepEqual(compact.result.structuredContent, catalog.json[1]);
const full = await rpc(books, 'tools/call', { name: 'find_books', arguments: { query: 'harbor' } });
assert.ok(full.result.structuredContent.books[0].cover);

const review = example('handoff');
const { bookingGateway } = await run(review.ts[0]);
let reservations = 0;
const booking = bookingGateway(key, async () => undefined, async () => {
  reservations++;
  return 'Reserved';
});
const args = { name: 'reserve_room', arguments: review.json[0] };
const pending = await rpc(booking, 'tools/call', args, headers);
const notice = pending.result.structuredContent.approval;
assert.equal(notice.status, 'pending');
assert.equal((await booking.handle(new Request(notice.url))).status, 401);
assert.equal(reservations, 0);
// Simulate a decision from trusted application code on this isolated fixture.
await booking.approvals.decide(notice.id, 'approve', { id: 'reviewer' });
const booked = await rpc(booking, 'tools/call', args, headers);
assert.equal(booked.result.content[0].text, 'Reserved');
assert.equal(reservations, 1);
await run(example('verification').ts[0]);
console.log('Verified guide snippets and JSON contracts across', pages.length, 'pages.');
