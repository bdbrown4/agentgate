// Gate packaging on one consistent version. Runs from `prepack`, so a
// mismatch between package.json and src/version.ts fails `npm pack` /
// `npm publish` before an artifact exists.
//
//   node scripts/check-version.mjs [root]
//
// Every place that embeds the release version must agree:
//   - sdks/typescript/package.json
//   - the matching workspace entry in the repository lockfile
//   - sdks/typescript/src/version.ts (CLI, MCP serverInfo, discovery card)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? join(import.meta.dirname, '..');
const failures = [];

const workspace = 'sdks/typescript';
const sdk = join(root, workspace);
const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (project.private !== true || !project.workspaces?.includes(workspace)) failures.push('expected private repository root and TypeScript workspace');
const pkg = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'));
const expected = pkg.version;

const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
const locked = lock.packages?.[workspace];
const link = lock.packages?.['node_modules/' + pkg.name];
if (pkg.name !== '@bdbrown4/agentgate' || pkg.repository?.directory !== workspace ||
    locked?.name !== pkg.name || link?.resolved !== workspace || !link.link) {
  failures.push('TypeScript package name, location or lockfile link does not match');
}
if (locked?.version !== expected) failures.push(`package-lock.json workspace version ${locked?.version ?? '(missing)'} != package.json ${expected}`);

const source = readFileSync(join(sdk, 'src', 'version.ts'), 'utf8');
const match = source.match(/export const VERSION = '([^']+)'/);
if (!match) failures.push('src/version.ts has no VERSION constant');
else if (match[1] !== expected) failures.push(`src/version.ts VERSION ${match[1]} != package.json ${expected}`);

for (const failure of failures) console.error(`check-version: ${failure}`);
if (failures.length) process.exit(1);
// stderr: runs from `prepack`, and `npm pack --json` output must stay pure JSON.
console.error(`check-version: all version sources agree on ${expected}`);
