import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { referencePages } from './reference.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
import { build } from './ui.mjs';
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'sdks/typescript/package.json'), 'utf8'));
const pages = referencePages(root, pkg.version);
const index = pages.find(p => p.path === 'reference/');
const symbols = pages.filter(p => p.symbol);
const modules = pages.filter(p => p.module && !p.symbol);
const byName = new Map(symbols.map(p => [p.symbol, p]));

test('reference routes and cross-links have exact casing and work on case-insensitive filesystems', () => {
  const paths = new Set(pages.map(p => p.path));
  assert.equal(new Set([...paths].map(p => p.toLowerCase())).size, pages.length);
  assert.equal(byName.size, symbols.length);
  for (const page of pages) {
    assert.match(page.path, /^reference\/(?:[\w-]+\/)*$/);
    assert.ok(page.markdown.startsWith('# ' + page.title + '\n'), page.title);
    for (const [, href] of page.markdown.matchAll(/\]\(\/(reference\/[^)]*)\)/g)) {
      assert.ok(paths.has(href), page.path + ' links to ' + href);
    }
  }
  assert.notEqual(byName.get('money').path.toLowerCase(), byName.get('Money').path.toLowerCase());
  assert.notEqual(byName.get('discoveryLinks').path.toLowerCase(), byName.get('DiscoveryLinks').path.toLowerCase());
  assert.ok(index.markdown.includes(pkg.version));
  for (const m of modules) assert.ok(index.markdown.includes('](/' + m.path + ')'), m.module);
  for (const p of symbols) {
    assert.ok(modules.some(m => m.module === p.module && m.markdown.includes('](/' + p.path + ')')), p.symbol);
    assert.ok(p.sourceUrl.includes('/blob/' + build.ref + '/sdks/typescript/src/'));
    const [file, line] = p.sourceUrl.split('/src/')[1].split('#L');
    assert.ok(fs.readFileSync(path.join(root, 'sdks/typescript/src', file), 'utf8').split('\n')[Number(line) - 1].includes(p.symbol), p.symbol);
    assert.doesNotMatch(p.markdown, /@internal|from 'agentgate'|\bprivate (?:readonly )?\w+;|\bundefined\.ts/);
  }
});

test('declarations track overloads, inferred return types, inherited options, and supporting types', () => {
  assert.equal(byName.get('selectResponse').signature.match(/function selectResponse/g).length, 3);
  assert.doesNotMatch(byName.get('AgentGateway').signature, /compactFormat|private |protected /);
  assert.match(byName.get('AgentGateway').signature, /handle\(/);
  assert.match(byName.get('GatewayOptions').markdown, /webMcp\.result/);
  assert.match(byName.get('CatalogProduct').signature, /description\?: string/);
  assert.match(byName.get('a2aReplyModes').signature, /supported: boolean/);
  assert.match(byName.get('FederatedA2A').markdown, /\]\(\/reference\/federation\/FederationSource\/\)/);
  assert.match(byName.get('createAgentGateway').markdown, /\]\(\/reference\/core\/GatewayOptions\/\)/);
  assert.match(byName.get('GatewayOptions').markdown, /\]\(\/reference\/core\/createAgentGateway\/\)/);
  assert.match(byName.get('OperationJournal').markdown, /interface OperationJournalOptions/);
  // The payment host has a module-local interface with the same name as
  // the public AP2 export. Its definition belongs inline, never as a link.
  assert.match(byName.get('PaymentHost').markdown, /interface MandateVerifier/);
  assert.doesNotMatch(byName.get('PaymentHost').markdown, /\/payments\/MandateVerifier\//);
  assert.match(byName.get('MandateVerifier').signature, /verifyPaymentMandate/);
  assert.match(byName.get('RedisLike').markdown, /Deprecated/);
});

test('release review symbols are preview features with the private workflow guide', () => {
  for (const name of ['captureBaseline', 'compareBaseline', 'GovernanceReport', 'buildGovernanceReport',
    'planFederation', 'createFederationInventory', 'compareFederationInventories']) {
    const page = byName.get(name);
    assert.equal(page.maturity, 'Preview', name);
    assert.ok(page.markdown.includes('](/docs/release-review/)'), name);
  }
  assert.equal(byName.get('createFederatedGateway').maturity, 'Supported');
});

test('all imports and examples compile and match every export in every entry point', () => {
  // A reference page can show an import in isolation or end at a local
  // result. Preserve strict type checking, but only require declarations
  // to be used in complete programs, such as the SDK and its tests.
  const config = path.join(root, 'sdks/typescript/tsconfig.json');
  const options = ts.getParsedCommandLineOfConfigFile(config, {}, ts.sys).options;
  assert.equal(options.strict, true);
  const paths = {};
  const originals = {};
  for (const [subpath, entry] of Object.entries(pkg.exports)) {
    const specifier = subpath.replace(/^\./, pkg.name);
    paths[specifier] = [path.join(root, entry.types.replace('./dist/', 'sdks/typescript/src/').replace(/\.d\.ts$/, '.ts'))];
    originals[specifier] = [];
  }
  const examples = new Map();
  for (const p of symbols) {
    const imports = [...p.markdown.matchAll(/^import (?:type )?\{ (\w+) \} from '([^']+)';$/gm)];
    assert.ok(imports.length, p.title);
    const example = p.markdown.match(/## Example\n\n```ts\n([\s\S]*?)\n```/)?.[1] ?? '';
    for (const [line, name, specifier] of imports) {
      assert.equal(name, p.title);
      originals[specifier].push(name);
      const key = path.join(root, 'site', 'example-' + examples.size + '.mts').replaceAll('\\', '/');
      examples.set(key, line + '\n' + example);
    }
  }
  const opts = {
    ...options,
    noEmit: true,
    noUnusedLocals: false,
    paths,
    rootDir: root,
  };
  const host = ts.createCompilerHost(opts);
  const read = host.readFile;
  host.readFile = file => examples.get(file.replaceAll('\\', '/')) ?? read(file);
  const program = ts.createProgram([...examples.keys()], opts, host);
  const checker = program.getTypeChecker();
  const errors = ts.getPreEmitDiagnostics(program);
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, host));
  assert.equal(Object.keys(pkg.exports).length, modules.length);
  for (const [spec, [source]] of Object.entries(paths)) {
    const module = checker.getSymbolAtLocation(program.getSourceFile(source));
    const names = checker.getExportsOfModule(module).map(s => s.name).sort();
    assert.deepEqual(originals[spec].sort(), names, spec);
  }
});
