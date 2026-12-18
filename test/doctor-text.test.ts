import test from 'node:test';
import assert from 'node:assert/strict';
import { textPointer } from '../src/doctor-text.ts';

const endpoint = new URL('https://shop.test/mcp');

test('visible endpoint text wins over an href, and a full URL wins over a path', () => {
  const anchor = '<a href="/mcp">MCP server</a>';
  assert.equal(textPointer(anchor, 'html', endpoint), 'link');
  assert.equal(textPointer(anchor + '<code>/mcp</code>', 'html', endpoint), 'path');
  assert.equal(textPointer(anchor + '<p>Use /mcp at https://shop.test/mcp.</p>', 'html', endpoint), 'url');
  assert.equal(textPointer('<a href="/mcp">https://shop.test/mcp</a>', 'html', endpoint), 'url');
  assert.equal(textPointer('<p>Endpoint (&#x2f;mcp)</p>', 'html', endpoint), 'path');
  const custom = new URL('https://shop.test/tools/serve?v=1&test=1');
  assert.equal(textPointer('<code>https://shop.test/tools/serve?v=1&amp;test=1</code>', 'html', custom), 'url');
});

test('metadata, inert nodes, hidden subtrees and attributes do not count as text', () => {
  const html = [
    '<head><title>/mcp</title><link rel="mcp" href="/mcp"></head>',
    '<!-- https://shop.test/mcp --><SCRIPT>const url = "/mcp"</SCRIPT>',
    '<template><a href="/mcp">/mcp</a></template><style>.a { content: "/mcp" }</style>',
    '<template><template></template>https://shop.test/mcp</template>',
    '<input hidden value="/mcp"><img alt="/mcp"><span title="x > /mcp">MCP</span>',
    '<div hidden><div>invisible</div><a href="/mcp">/mcp</a></div>',
    '<p aria-hidden="true">https://shop.test/mcp</p><div inert>/mcp</div>',
    '<span style="color:black; display: none !important">/mcp</span>',
    '<a href="/mcp" style="visibility:hidden">Connect</a>',
    '<a data-href="/mcp" title="fake href=/mcp" href="/other">Connect</a>',
  ].join('\n');
  assert.equal(textPointer(html, 'html', endpoint), 'none');
  assert.equal(textPointer(html + '<p aria-hidden="false">/mcp</p>', 'html', endpoint), 'path');
});

test('bare URLs, inline code, autolinks and Markdown destinations give distinct evidence', () => {
  assert.equal(textPointer('Use **https://shop.test/mcp**.', 'markdown', endpoint), 'url');
  assert.equal(textPointer('Use <https://shop.test/mcp>.', 'markdown', endpoint), 'url');
  assert.equal(textPointer('Use `/mcp`.', 'markdown', endpoint), 'path');
  assert.equal(textPointer('[Connect](https://shop.test/mcp "MCP")', 'markdown', endpoint), 'link');
  assert.equal(textPointer('[Connect](/mcp)', 'markdown', endpoint), 'link');
  assert.equal(textPointer('[Connect](</mcp>)', 'markdown', endpoint), 'link');
  assert.equal(textPointer('[Connect][MCP]\n\n[mcp]: https://shop.test/mcp', 'markdown', endpoint), 'link');
  assert.equal(textPointer('[MCP][]\n\n[mcp]: </mcp>', 'markdown', endpoint), 'link');
  assert.equal(textPointer('[unused]: https://shop.test/mcp', 'markdown', endpoint), 'none');
  assert.equal(textPointer('[https://shop.test/mcp](/mcp)', 'markdown', endpoint), 'url');
  assert.equal(textPointer('![Badge](/mcp) <!-- /mcp -->', 'markdown', endpoint), 'none');
});

test('partial matches and links relative to a different origin are not evidence', () => {
  for (const text of ['MCP', '/mcp/docs', '/mcp-client', '/mcp?other', '/foo/mcp', 'other.test/mcp',
    'https://other.test/mcp', 'https://shop.test/mcp-card', 'https://shop.test/mcp?other',
    'https://other.test/https://shop.test/mcp', 'https://other.test/?link=https://shop.test/mcp']) {
    assert.equal(textPointer(text, 'html', endpoint), 'none', text);
  }
  const other = new URL('https://other.test/guide/');
  assert.equal(textPointer('<a href="/mcp">/mcp</a>', 'html', endpoint, other), 'none');
  assert.equal(textPointer('<a href="https://shop.test/mcp">MCP</a>', 'html', endpoint, other), 'link');
  const nested = new URL('https://shop.test/subdir/');
  assert.equal(textPointer('<a href="mcp">MCP</a>', 'html', endpoint, nested), 'none');
  assert.equal(textPointer('[Connect](../mcp)', 'markdown', endpoint, nested), 'link');
});

test('unclosed and repeated markers are consumed without rescanning the page', () => {
  assert.equal(textPointer('<script>'.repeat(30_000) + '/mcp', 'html', endpoint), 'none');
  assert.equal(textPointer('<div title="' + '<a href='.repeat(40_000) + ' /mcp', 'html', endpoint), 'none');
  assert.equal(textPointer('<div '.repeat(98_000) + 'title=" /mcp', 'html', endpoint), 'none');
  assert.equal(textPointer('['.repeat(300_000) + ' /mcp', 'markdown', endpoint), 'path');
});
