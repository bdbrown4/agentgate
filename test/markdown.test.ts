import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgentGateway, prefersMarkdown as publicPrefersMarkdown } from '../src/index.ts';
import { estimateMarkdownTokens, markdownHeaders, markdownPage, prefersMarkdown } from '../src/markdown.ts';

const site = { name: 'Tiny shop', url: 'https://shop.example' };
const request = (method = 'GET', accept = 'text/markdown') =>
  new Request(site.url + '/products/42', { method, headers: { accept } });

test('edge and server helpers use one weighted Accept policy', () => {
  assert.equal(prefersMarkdown, publicPrefersMarkdown);
  for (const value of [
    'text/html;q=0.1, TEXT/MARKDOWN; Q=0.2',
    'text/html;q=0, text/*;q=.5',
    '*/*;q=.1, text/markdown',
    'text/html;note=";, text/markdown";q=.1, text/markdown; q = 0.9',
  ]) assert.equal(prefersMarkdown(value), true, value);
  for (const value of [
    null, undefined, '', 'text/*', '*/*', 'text/markdown, text/html',
    'text/markdown;q=0, */*;q=1', 'text/html, text/markdown;q=0.8',
    'text/markdown;q=1x', 'text/markdown;q=2', 'text/markdown;q=-1',
    'text/plain;note="hello, text/markdown, bye"',
  ]) assert.equal(prefersMarkdown(value), false, String(value));
});

test('header estimates use the final UTF-8 text and copy the host headers', () => {
  const text = '🥖 · $7\n';
  const headers = new Headers({ 'content-type': 'text/html', vary: 'Origin', link: '</font>; rel=preload' });
  const md = markdownHeaders(text, { headers, tokens: true });
  assert.equal(md.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(md.get('vary'), 'Origin, Accept');
  assert.equal(md.get('link'), headers.get('link'));
  assert.equal(headers.get('vary'), 'Origin');
  assert.equal(headers.get('content-type'), 'text/html');
  assert.equal(md.get('x-markdown-tokens'), String(Math.ceil(Buffer.byteLength(text) / 4)));
  assert.equal(estimateMarkdownTokens(''), 0);
  assert.equal(markdownHeaders(text).has('x-markdown-tokens'), false);
  assert.equal(markdownHeaders(text, { headers: { vary: '*' } }).get('vary'), '*');
  for (const value of [-1, NaN, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => markdownHeaders(text, { tokens: () => value }), RangeError);
  }
});

test('the public page helper renders the final Markdown once per GET or HEAD', async () => {
  const body = '# Tea\n\n$7\n\n[Menu](/)\n';
  const calls: string[] = [];
  const options = {
    render: async (req: Request) => { calls.push(req.method); return body; },
    tokens: (text: string) => { assert.equal(text, body); return 17; },
  };
  const get = await markdownPage(request(), options);
  const head = await markdownPage(request('HEAD'), options);
  assert.ok(get && head);
  assert.equal(await get.text(), body);
  assert.equal(head.body, null);
  assert.equal(get.headers.get('x-markdown-tokens'), '17');
  assert.deepEqual([...head.headers], [...get.headers]);
  assert.deepEqual(calls, ['GET', 'HEAD']);
});

test('page rendering falls through on other methods, HTML, absent renderer or missing content', async () => {
  const render = () => assert.fail('renderer should not run');
  for (const req of [request('POST'), request('OPTIONS'), request('GET', 'text/html'), request('HEAD', '*/*')]) {
    assert.equal(await markdownPage(req, { render }), undefined);
  }
  assert.equal(await markdownPage(request()), undefined);
  assert.equal(await markdownPage(request(), { render: () => null }), undefined);
  const empty = await markdownPage(request(), { render: () => '', tokens: true });
  assert.equal(empty?.headers.get('x-markdown-tokens'), '0');
});

test('guide token estimates are opt-in and match negotiated and fixed representations', async () => {
  const guides = { agents: true, agentsMarkdown: true, llmsTxt: true };
  for (const tokens of [undefined, true, (text: string) => text.length]) {
    const gateway = createAgentGateway({ site, guides: { ...guides, tokens } });
    for (const path of ['/agents', '/agents.md', '/llms.txt']) {
      const headers = { accept: 'text/markdown' };
      const get = await gateway.handle(new Request(site.url + path, { headers }));
      const head = await gateway.handle(new Request(site.url + path, { method: 'HEAD', headers }));
      const body = await get.text();
      const count = typeof tokens === 'function' ? tokens(body) : tokens ? estimateMarkdownTokens(body) : undefined;
      assert.equal(get.headers.get('x-markdown-tokens'), count === undefined ? null : String(count));
      assert.equal(get.headers.get('vary'), path === '/agents' ? 'Accept' : null);
      assert.deepEqual([...head.headers], [...get.headers]);
      assert.equal(head.body, null);
    }
    const html = await gateway.handle(new Request(site.url + '/agents'));
    assert.equal(html.headers.has('x-markdown-tokens'), false);
    assert.equal(html.headers.get('vary'), 'Accept');
  }
});
