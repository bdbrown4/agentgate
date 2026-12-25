import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway, buildPublicDescription, renderAgentsPage, renderAgentsMarkdown, escapeHtml } from '../src/index.ts';

const ok = async () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

function makeGateway(extra: Record<string, unknown> = {}, site: Record<string, string> = {}) {
  return createAgentGateway({
    site: { name: 'Guide Co', url: 'https://guides.example', description: 'Guides for agents.', ...site },
    auth: { keys: [{ key: 'customer-key', scopes: ['quotes:read'] }] },
    mcp: {
      tools: [
        { name: 'search', title: 'Catalog search', description: 'Search products.', inputSchema: { type: 'object' }, public: true, handler: ok },
        { name: 'my_quotes', description: 'Private quotes.', inputSchema: { type: 'object' }, scopes: ['quotes:read'], handler: ok },
      ],
    },
    ...extra,
  });
}

test('guide routes are off by default', async () => {
  const gw = makeGateway();
  assert.equal((await gw.handle(new Request('https://guides.example/agents'))).status, 404);
  assert.equal((await gw.handle(new Request('https://guides.example/agents.md'))).status, 404);
});

test('/agents renders an HTML guide with endpoint and transport near the top', async () => {
  const gw = makeGateway({ guides: { agents: true, facts: [{ title: 'Hours', body: '9-5 ET' }] } });
  const res = await gw.handle(new Request('https://guides.example/agents'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  const html = await res.text();
  assert.match(html, /<h1>Guide Co<\/h1>/);
  assert.match(html, /https:\/\/guides\.example\/mcp/);
  assert.match(html, /Streamable HTTP/);
  assert.match(html, /search/);
  assert.match(html, /Catalog search/);
  assert.doesNotMatch(html, /my_quotes/);
  assert.match(html, /Hours.*9-5 ET/s);
  assert.match(html, /rel="canonical" href="https:\/\/guides\.example\/"/);
  // No scripts: the guide never loads /webmcp.js for the host.
  assert.doesNotMatch(html, /<script/);
});

test('/agents.md renders Markdown with the same facts', async () => {
  const gw = makeGateway({ guides: { agentsMarkdown: true, facts: [{ title: 'Contact', body: 'agents@guides.example' }] } });
  const res = await gw.handle(new Request('https://guides.example/agents.md'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/markdown/);
  const md = await res.text();
  assert.match(md, /^# Guide Co$/m);
  assert.match(md, /MCP server: https:\/\/guides\.example\/mcp \(streamable-http, Streamable HTTP\)/);
  assert.match(md, /- search \(Catalog search\): Search products\./);
  assert.doesNotMatch(md, /my_quotes/);
  assert.match(md, /\*\*Contact\*\*: agents@guides\.example/);
});

test('rich llms.txt uses the shared description only when opted in', async () => {
  const plain = await makeGateway().handle(new Request('https://guides.example/llms.txt'));
  const plainBody = await plain.text();
  assert.doesNotMatch(plainBody, /## Tools/);

  const gw = makeGateway({ guides: { llmsTxt: true, agentsMarkdown: true } });
  const res = await gw.handle(new Request('https://guides.example/llms.txt'));
  const body = await res.text();
  assert.match(body, /## Connect/);
  assert.match(body, /## Tools/);
  assert.match(body, /\[search\]\(https:\/\/guides\.example\/mcp\)/);
  assert.doesNotMatch(body, /my_quotes/);
  assert.match(body, /## Guides/);
  assert.match(body, /Agents guide \(Markdown\)/);
});

test('host-supplied text is escaped in HTML guides', async () => {
  const gw = makeGateway(
    { guides: { agents: true, facts: [{ title: '<b>bold</b>', body: 'a & b "quoted"' }] } },
    { name: '<script>alert(1)</script>', description: 'Tom & Jerry' },
  );
  const html = await (await gw.handle(new Request('https://guides.example/agents'))).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Tom &amp; Jerry/);
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
});

test('guides respect a base path and HEAD', async () => {
  const gw = makeGateway({ basePath: '/api', guides: { agents: true } });
  const res = await gw.handle(new Request('https://guides.example/api/agents'));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /https:\/\/guides\.example\/api\/mcp/);
  const head = await gw.handle(new Request('https://guides.example/api/agents', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.match(head.headers.get('content-type') ?? '', /text\/html/);
});

test('hosts can render the same description into their own layouts', async () => {
  const gw = makeGateway();
  const description = buildPublicDescription(gw, { facts: [{ title: 'Extra', body: 'from the host' }] });
  assert.deepEqual(description.tools.map((t) => t.name), ['search']);
  assert.equal(description.mcp?.endpoint, 'https://guides.example/mcp');
  const md = renderAgentsMarkdown(description);
  assert.match(md, /\*\*Extra\*\*: from the host/);
  assert.match(renderAgentsPage(description), /from the host/);
});

test('disabled surfaces disappear from the description', async () => {
  const gw = makeGateway({ surfaces: { mcp: false, a2a: false } });
  const description = buildPublicDescription(gw);
  assert.equal(description.mcp, undefined);
  assert.equal(description.a2a, undefined);
  assert.deepEqual(description.tools, []);
});

test('/agents negotiates Markdown by weighted Accept and always varies on Accept', async () => {
  const gw = makeGateway({ guides: { agents: true } });
  const get = (accept?: string) => gw.handle(new Request('https://guides.example/agents', { headers: accept ? { accept } : {} }));

  const html = await get('text/html,application/xhtml+xml,text/markdown;q=0.8');
  assert.match(html.headers.get('content-type') ?? '', /text\/html/);
  assert.match(html.headers.get('vary') ?? '', /Accept/i);

  const negotiated = await get('text/markdown;q=0.9, text/html;q=0.5');
  assert.match(negotiated.headers.get('content-type') ?? '', /text\/markdown/);
  assert.match(negotiated.headers.get('vary') ?? '', /Accept/i);
  assert.match(await negotiated.text(), /^# Guide Co$/m);

  // Ties and wildcards keep HTML: it is the page's primary representation.
  assert.match((await get('*/*')).headers.get('content-type') ?? '', /text\/html/);
  assert.match((await get('text/markdown, text/html')).headers.get('content-type') ?? '', /text\/html/);
  // q=0 means "not acceptable", not "preferred".
  assert.match((await get('text/markdown;q=0')).headers.get('content-type') ?? '', /text\/html/);

  const head = await gw.handle(new Request('https://guides.example/agents', { method: 'HEAD', headers: { accept: 'text/markdown' } }));
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') ?? '', /text\/markdown/);
  assert.equal(await head.text(), '');
});

test('APIs and fixed documents never negotiate: Accept: text/markdown leaves them unchanged', async () => {
  const gw = makeGateway({ guides: { agents: true, agentsMarkdown: true } });
  const accept = { accept: 'text/markdown' };
  const type = async (path: string) =>
    (await gw.handle(new Request(`https://guides.example${path}`, { headers: accept }))).headers.get('content-type') ?? '';
  assert.match(await type('/.well-known/ai-catalog.json'), /application\/ai-catalog\+json/);
  assert.match(await type('/.well-known/mcp-server-card.json'), /application\/mcp-server-card\+json/);
  assert.match(await type('/mcp/server-card'), /application\/mcp-server-card\+json/);
  assert.match(await type('/agents.md'), /text\/markdown/);
});
