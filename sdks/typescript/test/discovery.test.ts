import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway, discoveryLinks, agentDiscoveryHeaders, agentHeadTags, agentNotice, mergeLinkHeader, mergeVary, parseLinkHeader } from '../src/index.ts';

const ok = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

function makeGateway(extra: Record<string, unknown> = {}) {
  return createAgentGateway({
    site: { name: 'Helper Co', url: 'https://helpers.example', description: 'Discovery helpers.' },
    mcp: { tools: [{ name: 'ping', description: 'Ping.', inputSchema: { type: 'object' }, public: true, handler: ok }] },
    ...extra,
  });
}

test('discovery links only include what the gateway serves', () => {
  const plain = discoveryLinks(makeGateway());
  assert.equal(plain.llmsTxt, '/llms.txt');
  assert.equal(plain.aiCatalog, '/.well-known/ai-catalog.json');
  assert.equal(plain.mcp, '/mcp');
  assert.equal(plain.a2a, '/a2a');
  assert.equal(plain.agents, undefined);
  assert.equal(plain.agentsMarkdown, undefined);

  const guided = discoveryLinks(makeGateway({ guides: { agents: true, agentsMarkdown: true } }), { absolute: true });
  assert.equal(guided.agents, 'https://helpers.example/agents');
  assert.equal(guided.agentsMarkdown, 'https://helpers.example/agents.md');

  const off = discoveryLinks(makeGateway({ surfaces: { llmsTxt: false, aiCatalog: false, a2a: false, mcp: false } }));
  assert.deepEqual(off, {});
});

test('one page description advertises the same enabled links in HTML and HTTP', () => {
  const gateway = makeGateway({ basePath: '/api', guides: { agents: true, agentsMarkdown: true } });
  const page = {
    markdownUrl: '/products/42?size=2&color=red',
    links: { agents: '/help', agentsMarkdown: 'https://docs.example/help.md', mcp: '/tools' },
  };
  const preload = '</fonts/site.woff>; rel=preload; as=font; crossorigin';
  const headers = agentDiscoveryHeaders(gateway, { page, link: preload, vary: 'Origin' });
  assert.ok(headers.link?.startsWith(preload + ', '));
  assert.equal(headers.vary, 'Origin, Accept');
  const links = parseLinkHeader(headers.link).slice(1);
  assert.deepEqual(links.map(({ rel, url }) => [rel, url]), [
    ['llms-txt', '/api/llms.txt'], ['service-doc', '/help'], ['service-doc', 'https://docs.example/help.md'],
    ['ai-catalog', '/api/.well-known/ai-catalog.json'], ['mcp', '/tools'], ['a2a', '/api/a2a'],
    ['alternate', '/products/42?size=2&color=red'],
  ]);
  assert.equal(links.at(-1)?.type, 'text/markdown');
  const tags = agentHeadTags(gateway, { page });
  assert.match(tags, /size=2&amp;color=red/);
  const attributes = tags.split('\n').map((tag) => Object.fromEntries(
    [...tag.matchAll(/(\w+)="([^"]+)"/g)].map(([, name, value]) => [name === 'href' ? 'url' : name, value.replaceAll('&amp;', '&')]),
  ));
  assert.deepEqual(attributes, links);
  assert.deepEqual(agentDiscoveryHeaders(gateway, { ...headers, page }), headers);
  const absolute = agentDiscoveryHeaders(gateway, { page, absolute: true });
  assert.match(absolute.link!, /<https:\/\/helpers.example\/api\/a2a>/);
  assert.match(absolute.link!, /<https:\/\/helpers.example\/products\/42\?/);
  assert.match(absolute.link!, /<https:\/\/docs.example\/help.md>/);
});

test('page options respect disabled routes and distinguish an independent guide from a page alternate', () => {
  const gateway = makeGateway({ guides: { agentsMarkdown: true }, surfaces: { a2a: false } });
  const page = { links: { a2a: '/other', agents: '/help' } };
  const headers = agentDiscoveryHeaders(gateway, { page });
  assert.doesNotMatch(headers.link!, /alternate|\/other|\/help/);
  assert.match(headers.link!, /service-doc/);
  assert.equal(headers.vary, undefined);
  const off = makeGateway({ surfaces: { llmsTxt: false, aiCatalog: false, a2a: false, mcp: false } });
  const preload = '</main.css>; rel=preload; as=style';
  assert.deepEqual(agentDiscoveryHeaders(off, { page, link: preload, vary: '*' }), { link: preload, vary: '*' });
  assert.equal(agentHeadTags(off, { page }), '');
  const own = agentDiscoveryHeaders(off, { page: { markdownUrl: '/' } });
  assert.deepEqual(own, { link: '</>; rel="alternate"; type="text/markdown"', vary: 'Accept' });
});

test('page links require encoded root-relative or HTTP(S) addresses', () => {
  const gateway = makeGateway();
  for (const markdownUrl of ['missing/slash', '//elsewhere', '/unsafe>link', '/line\nbreak', 'data:text/plain,x']) {
    assert.throws(() => agentHeadTags(gateway, { page: { markdownUrl } }), TypeError);
    assert.throws(() => agentDiscoveryHeaders(gateway, { page: { markdownUrl } }), TypeError);
  }
});

test('Link headers merge without duplicating existing entries', () => {
  const existing = '<https://cdn.example>; rel="preconnect", </llms.txt>; rel="llms-txt"';
  const merged = mergeLinkHeader(existing, [
    { url: '/llms.txt', rel: 'llms-txt' },
    { url: '/agents.md', rel: 'alternate', type: 'text/markdown' },
  ]);
  assert.equal(merged.match(/\/llms\.txt/g)?.length, 1);
  assert.match(merged, /^<https:\/\/cdn\.example>; rel="preconnect"/);
  assert.match(merged, /<https:\/\/cdn\.example>; rel="preconnect", <\/llms\.txt>; rel="llms-txt", <\/agents\.md>; rel="alternate"; type="text\/markdown"/);

  assert.deepEqual(parseLinkHeader(merged).map((e) => e.rel), ['preconnect', 'llms-txt', 'alternate']);
  assert.equal(mergeLinkHeader(undefined, []), '');
});

test('Link merges keep existing entries verbatim, including parameters the SDK does not know', () => {
  // A font preload carries `as` and a valueless `crossorigin`: re-serializing
  // the entry would silently drop both.
  const font = '</fonts/regular.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin';
  const merged = mergeLinkHeader(font, [{ url: '/llms.txt', rel: 'llms-txt' }]);
  assert.ok(merged.startsWith(`${font}, `), merged);
  assert.match(merged, /as=font/);
  assert.match(merged, /crossorigin/);

  // A quoted comma belongs to its entry, not to the entry separator.
  const media = '</print.css>; rel=preload; as=style; media="screen, print"';
  const withMedia = mergeLinkHeader(media, [{ url: '/llms.txt', rel: 'llms-txt' }]);
  assert.equal(parseLinkHeader(withMedia).length, 2);
  assert.match(withMedia, /media="screen, print"/);

  // Merging is idempotent: the SDK's own entries are not appended twice.
  assert.equal(mergeLinkHeader(merged, [{ url: '/llms.txt', rel: 'llms-txt' }]), merged);

  // An existing discovery link wins over the SDK's copy of it.
  const existing = '<https://site.example/llms.txt>; rel="llms-txt"';
  assert.equal(mergeLinkHeader(existing, [{ url: 'https://site.example/llms.txt', rel: 'llms-txt' }]), existing);
});

test('Vary merges case-insensitively and keeps a wildcard', () => {
  assert.equal(mergeVary('Origin, accept', ['Accept', 'Cookie']), 'Origin, accept, Cookie');
  assert.equal(mergeVary(undefined, ['Accept']), 'Accept');
  assert.equal(mergeVary('Origin', []), 'Origin');
  assert.equal(mergeVary('Origin, *', ['Accept']), '*');
});

test('Vary keeps existing values (and their spelling) in order', () => {
  assert.equal(mergeVary('Accept-Encoding', ['Accept']), 'Accept-Encoding, Accept');
  assert.equal(mergeVary('accept-encoding, Accept', ['accept']), 'accept-encoding, Accept');
});

test('response headers advertise guides and markdown with merged values', () => {
  const gw = makeGateway({ guides: { agents: true, agentsMarkdown: true } });
  const headers = agentDiscoveryHeaders(gw, { link: '<https://cdn.example>; rel="preconnect"', vary: 'Origin' });
  assert.match(headers.link ?? '', /rel="preconnect"/);
  assert.match(headers.link ?? '', /<\/agents>; rel="alternate"; type="text\/html"/);
  assert.match(headers.link ?? '', /<\/agents\.md>; rel="alternate"; type="text\/markdown"/);
  assert.match(headers.link ?? '', /rel="ai-catalog"/);
  assert.equal(headers.vary, 'Origin, Accept');

  const noMarkdown = agentDiscoveryHeaders(makeGateway());
  assert.equal(noMarkdown.vary, undefined);
});

test('head tags and notices only mention available destinations', () => {
  const gw = makeGateway();
  const tags = agentHeadTags(gw);
  assert.match(tags, /rel="ai-catalog"/);
  assert.match(tags, /rel="llms-txt"/);
  assert.doesNotMatch(tags, /agents\.md/);
  assert.doesNotMatch(tags, /<script/);

  const notice = agentNotice(gw);
  assert.match(notice, /<aside class="agentgate-notice">/);
  assert.match(notice, /llms\.txt/);
  assert.doesNotMatch(notice, /Agent guide/);
  assert.doesNotMatch(notice, /<script/);

  const guided = agentNotice(makeGateway({ guides: { agents: true, agentsMarkdown: true } }), { heading: 'Agents', className: 'note' });
  assert.match(guided, /<aside class="note">/);
  assert.match(guided, /Agent guide \(Markdown\)/);
});

test('host-supplied text is escaped', () => {
  const gw = makeGateway({ site: { name: '<img src=x onerror=alert(1)>', url: 'https://helpers.example' } });
  const notice = agentNotice(gw);
  assert.doesNotMatch(notice, /<img/);
  assert.match(notice, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('helpers never load webmcp.js, so a host registers browser tools exactly once', () => {
  const gw = makeGateway({ guides: { agents: true, agentsMarkdown: true } });
  const page = [
    '<head>',
    agentHeadTags(gw),
    '</head><body>',
    agentNotice(gw),
    '<script type="module" src="/webmcp.js"></script>',
    '</body>',
  ].join('\n');
  assert.equal(page.match(/webmcp\.js/g)?.length, 1);
  const helperOnly = agentHeadTags(gw) + agentNotice(gw) + JSON.stringify(agentDiscoveryHeaders(gw));
  assert.doesNotMatch(helperOnly, /webmcp/);
});

test('quoted Link parameters remain data and survive escaped quotes and commas', () => {
  const raw = '</guide>; title="ask rel=mcp, please"; rel=service-doc, </doc>; title="an \\"example, value\\""; rel=alternate';
  assert.deepEqual(parseLinkHeader(raw), [
    { url: '/guide', title: 'ask rel=mcp, please', rel: 'service-doc' },
    { url: '/doc', title: 'an "example, value"', rel: 'alternate' },
  ]);
  const extra = { url: '/api', rel: 'mcp', title: 'Durations "short, long" \\ docs' };
  const merged = mergeLinkHeader(raw, [extra]);
  assert.deepEqual(parseLinkHeader(merged).at(-1), extra);
  assert.equal(mergeLinkHeader(merged, [extra]), merged);
  assert.deepEqual(parseLinkHeader('</other>; unrelated=x; preload=1; title="rel=mcp"'), []);
});

test('a resolved Markdown path cannot turn into an authority', () => {
  for (const markdownUrl of ['/.//elsewhere.example/r.md', '/folder/..//elsewhere.example/doc', '/%2e//elsewhere.example/']) {
    assert.throws(() => agentDiscoveryHeaders(makeGateway(), { page: { markdownUrl } }), /[Aa]mbiguous/);
  }
});
