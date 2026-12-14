// Gate packaging on one consistent version. Runs from `prepack`, so a
// mismatch between package.json and src/version.ts fails `npm pack` /
// `npm publish` before an artifact exists.
//
//   node scripts/check-version.mjs [root]
//
// Every place that embeds the release version must agree:
//   - package.json "version"          (manifest + lockfile root)
//   - package-lock.json root entry    (what `npm ci` installs)
//   - src/version.ts VERSION          (CLI, MCP serverInfo, discovery card)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? join(import.meta.dirname, '..');
const failures = [];

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const expected = pkg.version;

const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
const lockRoot = lock.packages?.['']?.version;
if (lockRoot !== expected) failures.push(`package-lock.json root version ${lockRoot ?? '(missing)'} != package.json ${expected}`);

const source = readFileSync(join(root, 'src', 'version.ts'), 'utf8');
const match = source.match(/export const VERSION = '([^']+)'/);
if (!match) failures.push('src/version.ts has no VERSION constant');
else if (match[1] !== expected) failures.push(`src/version.ts VERSION ${match[1]} != package.json ${expected}`);

for (const failure of failures) console.error(`check-version: ${failure}`);
if (failures.length) process.exit(1);
// stderr: runs from `prepack`, and `npm pack --json` output must stay pure JSON.
console.error(`check-version: all version sources agree on ${expected}`);
