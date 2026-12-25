// Run after npm run build. Read the same public export map consumers import.
// An entry here confirms indexing only. The independent contracts exercise behavior.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const pkg = JSON.parse(read('sdks/typescript/package.json'));
const markdown = read('docs/language-reference.md');
const paths = Object.keys(pkg.exports).map(id => pkg.name + id.slice(1));
const documented = [];
const rows = new Map();
for (const line of markdown.split(/\r?\n/)) {
  if (!line.startsWith('| `')) continue;
  const cells = line.slice(1, -1).split('|').map(s => s.trim());
  const name = cells[0].slice(1, -1);
  if (name.startsWith('@')) {
    assert.equal(cells.length, 2, name);
    documented.push(name);
    continue;
  }
  assert.equal(cells.length, 5, 'Missing SDK column for ' + name);
  assert.ok(cells.every(cell => /^`[^`]+`$/.test(cell)), 'Expected an API or host equivalent for ' + name);
  assert.ok(!rows.has(name), 'Duplicate SDK row for ' + name);
  rows.set(name, cells);
}
assert.deepEqual(documented.sort(), paths.sort(), 'Update the cross-language entry point list');
const runtime = new Set();
for (const path of paths) {
  const module = await import(path);
  for (const key of Object.keys(module)) runtime.add(key);
}
assert.deepEqual([...rows.keys()].sort(), [...runtime].sort(), 'Update the cross-language SDK rows');
assert.ok(markdown.includes('**' + paths.length + ' entry points**'));
assert.ok(markdown.includes('**' + runtime.size + ' distinct runtime exports**'));
console.log('PASS', paths.length, 'entry points and', runtime.size, 'distinct runtime exports indexed across five SDKs');

// Follow the actual option declarations. Expand the host-level objects whose
// field names vary between SDKs. Independently constructed services (for
// example ApprovalGate) have their own configuration in the linked guides.
const declarations = new Map();
for (const source of ['src/types.ts', 'src/surfaces/mcp.ts']) {
  const file = ts.createSourceFile(source, read('sdks/typescript/' + source), ts.ScriptTarget.Latest);
  for (const node of file.statements) {
    if (ts.isInterfaceDeclaration(node)) declarations.set(node.name.text, node);
  }
}
const groups = new Map(Object.entries({
  site: 'SiteInfo', auth: 'AuthOptions', hooks: 'GatewayHooks',
  cors: 'CorsOptions', mcp: 'McpHandlers',
}));
const settings = [];
for (const option of declarations.get('GatewayOptions').members) {
  const name = option.name.text;
  const group = groups.get(name);
  if (group || (ts.isTypeLiteralNode(option.type) && name !== 'surfaces')) {
    const children = (group ? declarations.get(group) : option.type).members;
    for (const field of children) settings.push(name + '.' + field.name.text);
  } else {
    settings.push(name);
  }
}
const options = [];
for (const line of read('docs/native-configuration.md').split(/\r?\n/)) {
  if (!line.startsWith('| `')) continue;
  const cells = line.slice(1, -1).split('|').map(s => s.trim());
  assert.equal(cells.length, 5, 'Expected an option for each host in ' + line);
  assert.ok(cells.every(Boolean), 'Blank configuration cell in ' + line);
  options.push(cells[0].slice(1, -1));
}
assert.deepEqual(options.sort(), settings.sort(), 'Update the gateway configuration comparison');
console.log('PASS', options.length, 'gateway options, groups and registration points indexed across five SDKs');
