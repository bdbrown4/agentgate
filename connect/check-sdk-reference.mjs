// Run after npm run build. Read the same public export map consumers import.
// An entry here confirms indexing only. The independent contracts exercise behavior.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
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
