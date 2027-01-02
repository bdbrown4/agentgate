// Inspect the actual GitHub Pages artifact. No server, network, or source writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';

import { build, git } from './ui.mjs';
const pkg = JSON.parse(readFileSync(new URL('../sdks/typescript/package.json', import.meta.url), 'utf8'));
const out = fileURLToPath(new URL('./out/', import.meta.url));
const home = new URL(pkg.homepage);
const absolute = file => new URL(file, home).href;
const read = file => readFileSync(join(out, file), 'utf8');
const files = new Set(readdirSync(out, { recursive: true })
  .filter(file => statSync(join(out, file)).isFile()).map(file => file.replaceAll('\\', '/')));
const html = new Map([...files].filter(f => f.endsWith('.html')).map(f => [f, read(f)]));
const articles = [...files].filter(f => /(^|\/)index\.md$/.test(f)).map(f => f.slice(0, -'index.md'.length));
const latest = articles.filter(slug => !slug.startsWith('v/'));
const versions = articles.flatMap(slug => slug.match(/^v\/([^/]+)\/$/)?.[1] ?? []);
const search = JSON.parse(read('search.json'));
const api = JSON.parse(read('api.json'));
const catalog = JSON.parse(read('.well-known/ai-catalog.json'));

test('language choices agree across the homepage, Markdown and discovery metadata', () => {
  const index = read('index.html');
  const path = 'docs/languages/';
  const guide = read(path + 'index.html');
  const labels = { typescript: 'TypeScript', python: 'Python', net: '.NET', go: 'Go', rust: 'Rust' };
  for (const [id, label] of Object.entries(labels)) {
    assert.ok(index.includes(path + '#' + id + '">' + label + '</a>'), label);
    assert.ok(guide.includes('id="' + id + '"'), id);
    for (const file of ['index.md', 'agents.md', 'llms.txt']) assert.ok(read(file).includes(label), file + ' ' + label);
  }
  for (const file of ['index.md', 'docs/index.md', 'agents.md', 'llms.txt']) assert.ok(read(file).includes(path), file);
  const data = JSON.parse(index.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
  assert.deepEqual(data.programmingLanguage, ['TypeScript','Python','C#','Go','Rust']);
  assert.ok(search.some(a => a.path === path && a.title === 'Choose your language'));
  assert.equal((read(path + 'index.md').match(/--source 8001/g) ?? []).length, 5);
  assert.match(read('reference/index.md'), /TypeScript/);
});

test('README and Pages install commands match the individual SDK releases', () => {
  const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const version = (path, pattern) => {
    const value = source('sdks/' + path).match(pattern)?.[1];
    assert.ok(value, 'Missing version in ' + path);
    return value;
  };
  const toml = /^version\s*=\s*"([^"]+)"/m;
  const csproj = /<Version>([^<]+)<\/Version>/;
  const python = version('python/pyproject.toml', toml);
  const dotnet = version('dotnet/AgentGate.Connect/AgentGate.Connect.csproj', csproj);
  const doctor = version('dotnet/DoctorCli/DoctorCli.csproj', csproj);
  const go = version('go/internal/release/version.go', /const Version = "([^"]+)"/);
  const rust = version('rust/Cargo.toml', toml);
  const root = source('README.md');
  const choose = read('docs/languages/index.md');
  const libraries = {
    typescript: 'npm install @bdbrown4/agentgate@' + pkg.version,
    python: 'python -m pip install agentgate-connect==' + python,
    dotnet: 'dotnet add package AgentGate.Connect --version ' + dotnet,
    go: 'go get github.com/bdbrown4/agentgate/sdks/go/gateway@v' + go,
    rust: 'cargo add agentgate-connect@=' + rust,
  };
  for (const [sdk, current] of Object.entries({python, dotnet, go, rust})) {
    const guide = read('docs/native-' + sdk + '/index.md');
    assert.ok(guide.includes(current), sdk + ' guide needs its current package version ' + current);
  }
  for (const [sdk, install] of Object.entries(libraries)) {
    assert.ok(root.includes('`' + install + '`'), 'README install table needs ' + install);
  }
  const commands = [...Object.entries(libraries),
    ['dotnet/DoctorCli', 'AgentGate.Connect.Doctor --version ' + doctor],
    ['go', 'agentgate-doctor-go@v' + go],
    ['rust', 'cargo install agentgate-connect --version ' + rust + ' --locked'],
  ];
  for (const [sdk, command] of commands) {
    assert.ok(choose.includes(command), 'language guide needs ' + command);
    assert.ok(source('sdks/' + sdk + '/README.md').includes(command), sdk + ' README needs ' + command);
  }
  // A current install table alone can hide stale npx examples further down.
  for (const [name, text] of [['README', root], ['TypeScript', source('sdks/typescript/README.md')],
    ['quickstart', read('docs/quickstart/index.md')], ['release review', read('docs/release-review/index.md')]]) {
    const pins = [...text.matchAll(/@bdbrown4\/agentgate@([\w.+-]+)/g)].map(match => match[1]);
    assert.deepEqual([...new Set(pins)], [pkg.version], name + ' CLI and install versions');
  }
});

test('Each native SDK links to a first public gateway and an independent check', () => {
  const choose = read('docs/languages/index.md');
  const lookup = read('docs/language-reference/index.md');
  for (const name of ['python', 'dotnet', 'go', 'rust']) {
    const path = 'docs/native-' + name + '/';
    const quickstart = read(path + 'index.md');
    assert.ok(choose.includes(path), name + ' has an embedded path');
    assert.ok(read('docs/index.md').includes(path));
    assert.ok(read('llms.txt').includes(path));
    assert.ok(search.some(entry => entry.path === path));
    assert.match(quickstart, /--expect-tools quote_cart --json/);
    assert.match(quickstart, /"quantity": 2, "sliced": true/);
    assert.match(quickstart, /assessments\.connection\.outcome/);
    assert.match(quickstart, /totalCents/);
    assert.doesNotMatch(quickstart, /publication is pending|set up the preview/i);
  }
  assert.ok(choose.includes('docs/language-reference/'));
  for (const name of ['createAgentGateway', 'probeSite', 'selectResponse', 'webMcpScript']) {
    assert.ok(lookup.includes(name), name + ' is indexed');
  }
});

test('every current technical guide has HTML, Markdown, search and llms.txt entries', () => {
  const sources = readdirSync(new URL('../docs/', import.meta.url))
    .filter(file => file.endsWith('.md') && file !== 'README.md');
  const entries = new Set(search.map(item => item.path));
  const llms = read('llms.txt');
  for (const file of sources) {
    const slug = file.slice(0, -3);
    const path = slug === 'doctor' ? 'doctor/' : 'docs/' + slug + '/';
    assert.ok(files.has(path + 'index.html'), file + ' missing from Pages');
    assert.ok(files.has(path + 'index.md'), file + ' missing Markdown');
    assert.ok(entries.has(path), file + ' missing from search');
    assert.ok(llms.includes(absolute(path + 'index.md')), file + ' missing from llms.txt');
  }
});

test('the search quality guide and its offline fixture are reachable from each test path', () => {
  const path = 'docs/search-quality/';
  const guide = read(path + 'index.md');
  assert.ok(guide.includes('examples/search-quality/menu.json'), 'missing offline fixture');
  for (const file of ['docs/index.md', 'docs/languages/index.md', 'examples/verification/index.md',
    'examples/index.md', 'doctor/index.md', 'docs/native-doctor/index.md', 'docs/support/index.md']) {
    assert.ok(read(file).includes(path), file);
  }
});

test('transaction guide covers runtime limits, recovery tests and all five bindings', () => {
  const path = 'docs/transactions/';
  const guide = read(path + 'index.md');
  for (const name of ['runTransactionContract','run_transaction_contract','TransactionContract.RunAsync',
    'contract.RunTransaction','transaction_claim','lookup','transaction-protocols.py','transaction-browser.mjs'])
    assert.ok(guide.includes(name), name);
  for (const file of ['docs/index.md','llms.txt','docs/languages/index.md','examples/verification/index.md'])
    assert.ok(read(file).includes(path), file);
  assert.ok(search.some(item => item.path === path));
});

test('the read-only contract guide links the five implementations and the test boundary', () => {
  const path = 'docs/contract-testing/';
  const guide = read(path + 'index.md');
  for (const name of ['runReadOnlyContract','run_read_only_contract','ReadOnlyContract.RunAsync',
    'contract.RunReadOnly','ContractHost','webmcp/state','contract-conformance.py']) assert.ok(guide.includes(name), name);
  for (const file of ['docs/index.md','llms.txt','docs/languages/index.md','examples/verification/index.md'])
    assert.ok(read(file).includes(path), file);
  assert.ok(search.some(item => item.path === path));
});

test('MCP analytics is discoverable and documents all five host bindings', () => {
  const path = 'docs/mcp-analytics/';
  const guide = read(path + 'index.md');
  for (const binding of ['createMcpAnalytics', 'mcp_analytics=metrics', 'McpAnalytics = metrics',
    'gateway.NewMCPAnalytics', 'set_mcp_analytics']) assert.ok(guide.includes(binding), binding);
  for (const file of ['docs/index.md','llms.txt','docs/mcp/index.md']) assert.ok(read(file).includes(path), file);
  assert.ok(search.some(item => item.path === path));
});

test('Connect and native Doctor guide readers to all four language packages', () => {
  for (const slug of ['connect', 'native-doctor']) {
    const page = read('docs/' + slug + '/index.md');
    for (const name of ['python', 'dotnet', 'go', 'rust']) {
      assert.ok(page.includes('/sdks/' + name + '/README.md'), slug + ' links ' + name);
    }
    assert.ok(read('docs/index.md').includes('/docs/' + slug + '/'));
    assert.ok(read('llms.txt').includes('/docs/' + slug + '/'));
    assert.ok(search.some(item => item.path === 'docs/' + slug + '/'));
  }
  const native = read('docs/native-doctor/index.md');
  for (const language of ['py', 'dotnet', 'go', 'rs']) assert.ok(native.includes('agentgate-doctor-' + language));
  assert.match(native, /--cases cases\.json --allow-tools lookup/);
});
const ids = new Map([...html].map(([file, source]) =>
  [file, [...source.matchAll(/\sid=["']([^"']+)["']/g)].map(m => m[1])]));
const local = /^(?:127(?:\.\d+){3}|localhost\.?|\[::1\]|0\.0\.0\.0)$/i;
const decode = t => t.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<')
  .replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const md = new Marked();
const linksOf = text => {
  const links = [];
  // Parsing Markdown keeps commands and literal localhost examples out of the link graph.
  md.walkTokens(md.lexer(text), t => {
    if (t.type === 'link' || t.type === 'image') links.push(t.href);
  });
  return links;
};

test('the bakery walkthrough connects discovery, contracts and production monitoring', () => {
  const path = 'docs/rustbelt-bakehouse/';
  const links = [path, 'docs/contract-testing/', 'docs/transactions/', 'docs/mcp-analytics/'];
  const destinations = from => {
    const source = read(from);
    const hrefs = from.endsWith('.html')
      ? [...source.matchAll(/<a\s[^>]*?href="([^"]+)"/g)].map(m => m[1])
      : linksOf(source);
    return new Set(hrefs.map(href => {
      const url = new URL(href, absolute(from));
      url.hash = '';
      return url.href.replace(/index\.md$/, '');
    }));
  };
  for (const from of ['index.html', 'index.md', 'agents.md', 'docs/index.md', 'examples/index.md',
    'examples/verification/index.md', 'docs/languages/index.md', path + 'index.md']) {
    const targets = destinations(from);
    for (const guide of links) {
      if (from !== guide + 'index.md') assert.ok(targets.has(absolute(guide)), from + ' should link to ' + guide);
    }
  }
  for (const from of ['docs/data-boundaries/', 'docs/deployment/', 'doctor/', 'docs/native-doctor/']) {
    assert.ok(destinations(from + 'index.md').has(absolute('docs/mcp-analytics/')), from + ' should explain MCP counts');
  }
});

function target(from, href) {
  const url = new URL(decode(href), absolute(from));
  if (['mailto:', 'tel:', 'data:'].includes(url.protocol)) return;
  if (local.test(url.hostname)) return 'local development host';
  if (!/^https?:$/.test(url.protocol)) return 'unsupported protocol';
  if (url.hostname !== home.hostname) return;
  if (url.origin !== home.origin || !url.pathname.startsWith(home.pathname)) return 'outside the Pages base path';
  let path = decodeURIComponent(url.pathname.slice(home.pathname.length));
  if (!path || path.endsWith('/')) path += 'index.html';
  // Use the artifact inventory rather than existsSync. Windows would otherwise
  // accept mismatched casing that returns 404 on GitHub Pages.
  if (!files.has(path)) return 'no file at ' + path;
  if (url.hash) {
    const rendered = path.replace(/index\.md$/, 'index.html');
    const fragment = decodeURIComponent(url.hash.slice(1));
    if (ids.has(rendered) && !ids.get(rendered).includes(fragment)) return 'missing ID in ' + rendered;
  }
}

// GitHub turns each space into a dash, including the spaces around the
// hyphen in a release heading. Pages has its own renderer and ID checks.
function markdownAnchors(source) {
  const ids = new Set();
  for (const token of md.lexer(source)) {
    if (token.type !== 'heading') continue;
    const slug = token.text.trim().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/<[^>]+>/g, '').toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
    let id = slug;
    for (let i = 1; ids.has(id); i++) id = slug + '-' + i;
    ids.add(id);
  }
  for (const [, id] of source.matchAll(/<a\s[^>]*?\b(?:name|id)="([^"]+)"/g)) ids.add(id);
  return ids;
}

test('repository guides link to tracked files, Markdown headings and built Pages destinations', t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
  // Check the spelling that will reach GitHub, even on a case-insensitive disk.
  const paths = new Set(tracked);
  for (const path of tracked) {
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) paths.add(dir);
  }
  const guides = tracked.filter(file => file.endsWith('.md')
    && (!file.startsWith('docs/archive/') || file === 'docs/archive/README.md')
    && !file.startsWith('demo/contextmax/reconcile/corpus/') && file !== 'examples/next/AGENTS.md');
  const sourceURL = git + '/blob/main/';
  const prefix = new URL(sourceURL).pathname;
  const anchors = new Map();
  const problems = [];
  let count = 0;
  for (const file of guides) {
    const source = readFileSync(join(root, file), 'utf8');
    // A reader may copy one command into a directory without a local installation.
    assert.doesNotMatch(source, /\bnpx\s+agentgate\b/, file + ' must name the scoped npm package');
    const links = linksOf(source);
    if (file === 'README.md') {
      // The demo and its reduced-motion poster live in an HTML picture element.
      const picture = source.match(/<picture>([\s\S]+?)<\/picture>/)?.[1] ?? '';
      for (const attr of ['src', 'srcset']) {
        const path = picture.match(new RegExp(`\\b${attr}="([^"]+)"`))?.[1];
        assert.ok(path, 'Missing README ' + attr);
        links.push(path);
      }
    }
    for (const href of links) {
      const context = file + ' → ' + href;
      if (href.startsWith('/') || href.startsWith(home.origin + '/')) {
        const link = href.startsWith('/') ? href.slice(1) : href;
        const problem = target('', link);
        if (problem) problems.push(context + ' (' + problem + ')');
        count++;
        continue;
      }

      // Package READMEs use absolute GitHub links so they work on registries.
      const canonical = href.replace(git + '/tree/main/', sourceURL);
      const destination = new URL(canonical, sourceURL + file);
      if (!destination.href.startsWith(sourceURL)) {
        if (!URL.canParse(href)) problems.push(context + ' (outside the repository)');
        continue;
      }
      const path = decodeURIComponent(destination.pathname.slice(prefix.length)).replace(/\/$/, '');
      count++;
      if (!paths.has(path) || !existsSync(join(root, path))) {
        problems.push(context + ' (missing path)');
      } else if (destination.hash && path.endsWith('.md')) {
        if (!anchors.has(path)) anchors.set(path, markdownAnchors(readFileSync(join(root, path), 'utf8')));
        if (!anchors.get(path).has(decodeURIComponent(destination.hash.slice(1)))) {
          problems.push(context + ' (missing heading)');
        }
      }
    }
  }
  t.diagnostic(guides.length + ' Markdown files, ' + count + ' local and project links');
  assert.deepEqual(problems, []);
});

test('HTML, Markdown and stylesheet destinations exist, including cross-page fragments', () => {
  const problems = [];
  const check = (from, href) => {
    const issue = target(from, href);
    if (issue) problems.push(from + ' → ' + href + ' (' + issue + ')');
  };
  for (const [file, markup] of html) {
    assert.equal(new Set(ids.get(file)).size, ids.get(file).length, 'Duplicate ID on ' + file);
    for (const [, href] of markup.matchAll(/\s(?:src|href|action|poster|data-markdown)=["']([^"']+)["']/g)) check(file, href);
    for (const [, path] of markup.matchAll(/<option\s+value="(\/[^"]+)"/g)) check(file, path);
  }
  for (const file of files) {
    if (file.endsWith('.md') || file.endsWith('llms.txt')) {
      for (const href of linksOf(read(file))) check(file, href);
    }
    if (file.endsWith('.css')) {
      for (const [, href] of read(file).matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/g)) check(file, href);
    }
  }
  assert.equal(problems.length, 0, problems.slice(0, 25).join('\n'));
});

test('only the current docs and playground load the counter and explain retention', () => {
  const eligible = new Set(latest.filter(path => path !== 'doctor/').map(path => path + 'index.html'));
  for (const [file, markup] of html) {
    assert.equal(markup.includes('src="' + home.pathname + 'assets/counts.js"'), eligible.has(file), file);
    if (eligible.has(file)) {
      assert.match(markup, /Usage counts and privacy/);
      assert.match(markup, /daily totals for up to 90 days/);
      assert.match(markup, /separate request logs/);
    }
  }
});

test('the README and published protocol guide agree on adoption for each integration', () => {
  const guide = 'docs/protocol-adoption/';
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const adoption = source => md.lexer(source)
    .filter(t => t.type === 'table' && t.header[1]?.text === 'Adoption')
    .flatMap(t => t.rows.map(([name, status]) => [name.text, status.text]))
    .sort(([a], [b]) => a.localeCompare(b));
  const profiles = adoption(read(guide + 'index.md'));
  assert.ok(profiles.length > 0);
  assert.deepEqual(adoption(readme), profiles);
  assert.ok(linksOf(readme).includes(absolute(guide)));
  assert.ok(html.get('index.html').includes('href="' + home.pathname + guide + '"'));
});

test('every article has a canonical URL, Markdown alternate, discovery metadata and the correct version', () => {
  assert.equal(new Set(articles.map(s => s.toLowerCase())).size, articles.length, 'Conflicting article slugs');
  for (const [file, markup] of html) {
    if (file !== '404.html' && !file.startsWith('demo/') && markup.includes('type="application/ld+json"')) {
      assert.ok(files.has(file.replace(/index\.html$/, 'index.md')), 'Missing Markdown for ' + file);
    }
  }
  const titles = new Map(search.map(item => [item.path, item]));
  for (const slug of articles) {
    assert.match(slug, /^(?:[a-zA-Z0-9._-]+\/)*$/);
    const markup = html.get(slug + 'index.html');
    assert.ok(markup, 'Missing HTML for ' + slug);
    const archived = slug.match(/^v\/(\d+\.\d+\.\d+)\//)?.[1];
    const version = archived ?? pkg.version;
    const markupLinks = new Map([...markup.matchAll(/<link rel="([^"]+)"[^>]*?href="([^"]+)"/g)]
      .map(([, relation, href]) => [relation, href]));
    for (const [rel, path] of Object.entries({
      canonical: slug, alternate: slug + 'index.md', 'llms-txt': 'llms.txt',
      'ai-catalog': '.well-known/ai-catalog.json', 'service-doc': 'agents.md',
    })) assert.equal(markupLinks.get(rel), absolute(path), slug + ' ' + rel);
    assert.match(markup, /<link rel="alternate" type="text\/markdown"/);
    assert.match(read(slug + 'index.md'), /^# \S/, slug + ' Markdown title');
    const metadata = JSON.parse(markup.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(metadata.url, absolute(slug));
    assert.equal(metadata.version, version, slug);
    if (archived) {
      assert.ok(versions.includes(archived), 'Missing version index for ' + slug);
      assert.match(markup, /class="archived"/, slug);
      assert.ok(!titles.has(slug), 'Archive in current search index ' + slug);
    } else {
      const item = titles.get(slug);
      assert.ok(item?.keywords?.trim() && item.group && item.title && item.description, 'Missing search metadata for ' + slug);
      assert.equal(item.title, metadata.name, slug);
      assert.equal(item.description, metadata.description, slug);
      const title = decode(markup.match(/<title>([^<]+)<\/title>/)[1]);
      if (slug) assert.equal(title, item.title + ' · AgentGate', slug);
      else assert.ok(title.startsWith(item.title + ' · '));
    }
    if (slug && slug !== 'playground/') {
      const picker = markup.match(/<select aria-label="Documentation version">([\s\S]*?)<\/select>/)?.[1];
      assert.ok(picker, 'Missing version selector on ' + slug);
      const options = [...picker.matchAll(/<option value="([^"]+)"\s*(selected)?>([^<]*)/g)];
      assert.deepEqual(options.filter(m => m[2]).map(m => m[1]), [home.pathname + slug], slug);
      assert.deepEqual(options.map(m => m[3]).sort(), [build.label, ...versions.map(v => 'v' + v)].sort(), slug);
      if (!build.released && !archived) {
        assert.ok(markup.includes('<b>unreleased changes</b>' + build.scope), slug);
        assert.ok(read(slug + 'index.md').includes('unreleased changes' + build.scope), slug);
        if (build.previous) assert.ok(versions.includes(build.previous), 'missing latest tagged archive');
      }
      for (const [, value, , label] of options) {
        const release = label.split(' ')[0].slice(1);
        if (label === build.label) assert.ok(!value.startsWith(home.pathname + 'v/'), slug);
        else assert.ok(value.startsWith(home.pathname + 'v/' + release + '/'), slug + ' → ' + value);
      }
    }
  }
});

test('search, sitemap and full-text documentation cover current pages exactly once', () => {
  for (const path of ['', 'docs/', 'docs/quickstart/', 'doctor/', 'examples/', 'playground/', 'changelog/', 'reference/']) {
    assert.ok(latest.includes(path), 'Missing required destination ' + path);
  }
  assert.deepEqual(search.map(page => page.path).sort(), [...latest].sort());
  const sitemap = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => decode(m[1]));
  assert.deepEqual(sitemap.sort(), latest.map(absolute).sort());
  const [intro, ...chapters] = read('llms-full.txt').split('\n---\n\nSource: ');
  assert.equal(intro.trim(), read('llms.txt').trim());
  const sources = [];
  for (const chapter of chapters) {
    const [source, ...body] = chapter.split('\n');
    sources.push(source);
    assert.ok(source.startsWith(pkg.homepage));
    const file = source.slice(pkg.homepage.length);
    assert.ok(files.has(file), source);
    assert.equal(body.join('\n').trim(), read(file).trim(), source);
  }
  assert.deepEqual(sources.sort(), latest.map(s => absolute(s + 'index.md')).sort());
});

test('machine-readable API matches package subpaths, exact signatures, source links, and search results', () => {
  assert.equal(api.package, pkg.name);
  assert.equal(api.version, pkg.version);
  assert.equal(api.release, build.typescriptReleased);
  assert.equal(api.sourceRef, build.ref);
  const reference = latest.filter(slug => slug.startsWith('reference/') && slug !== 'reference/');
  assert.deepEqual(api.entries.map(e => e.url).sort(), reference.map(absolute).sort());
  const modules = api.entries.filter(e => !e.symbol).map(e => e.module === 'core' ? '.' : './' + e.module);
  assert.deepEqual(modules.sort(), Object.keys(pkg.exports).sort());
  for (const entry of api.entries) {
    const path = entry.url.slice(pkg.homepage.length);
    assert.equal(entry.markdown, absolute(path + 'index.md'));
    const item = search.find(result => result.path === path);
    assert.equal(item.group, 'API reference');
    assert.equal(item.description, entry.description);
    if (!entry.symbol) continue;
    assert.equal(item.title, entry.symbol);
    assert.equal(item.kind, entry.kind);
    assert.ok(entry.signature && entry.signature.includes(entry.symbol), path);
    assert.ok(entry.source.startsWith('https://github.com/bdbrown4/agentgate/blob/' + build.ref + '/sdks/typescript/src/'), path);
    const body = read(path + 'index.md');
    assert.ok(body.includes(entry.signature) && body.includes(entry.source), 'Missing signature or source in ' + path);
  }
});

test('discovery advertises only published documents and the documentation browser script', () => {
  assert.equal(catalog.host.identifier, absolute(''));
  assert.equal(catalog.host.documentationUrl, absolute('docs/'));
  const advertised = ['llms.txt', 'agents.md', 'api.json', 'webmcp.js'];
  assert.deepEqual(catalog.entries.map(e => e.url).sort(), advertised.map(absolute).sort());
  assert.equal(new Set(catalog.entries.map(e => e.identifier)).size, catalog.entries.length);
  for (const item of catalog.entries) assert.ok(item.type && item.description && files.has(item.url.slice(pkg.homepage.length)));
  const symbols = new Set(api.entries.filter(e => e.symbol).map(e => e.markdown));
  const expected = latest.map(s => absolute(s + 'index.md')).filter(u => !symbols.has(u));
  const links = linksOf(read('llms.txt'));
  for (const resource of ['llms-full.txt', 'agents.md', 'api.json']) assert.ok(links.includes(absolute(resource)), resource);
  assert.deepEqual(links.filter(href => href.endsWith('/index.md')).sort(), expected.sort());
  for (const tool of ['search_agentgate_docs', 'read_agentgate_doc']) {
    assert.ok(read('webmcp.js').includes(tool) && read('agents.md').includes(tool), tool);
  }
  for (const file of ['llms.txt', 'agents.md', '.well-known/ai-catalog.json', 'demo/llms.txt']) {
    assert.doesNotMatch(read(file), /(?:https?:\/\/(?:localhost\b|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)|localhost:\d+)/i, file);
  }
  assert.ok(![...files].some(file => file.startsWith('demo/.well-known/')), 'Static demo contains local server snapshots');
});
