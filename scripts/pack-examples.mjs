// Pack the workspace into one tarball and point both consumer examples at it,
// so the fixtures always consume exactly the artifact that would be published.
//
//   node scripts/pack-examples.mjs          pack, rewrite package.json, install
//   node scripts/pack-examples.mjs --check  verify the examples consume the current version
//
// The tarball lands in examples/artifacts/ (git-ignored); the examples'
// package.json files are updated to file:../artifacts/<name>.tgz.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// npm is npm.cmd on Windows: run it through the shell there.
const npm = (args, options) => execFileSync('npm', args, { shell: process.platform === 'win32', ...options });
const examples = ['express', 'next'];
const artifacts = join(root, 'examples', 'artifacts');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const expectedTgz = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
const check = process.argv.includes('--check');

const readExample = (name) => JSON.parse(readFileSync(join(root, 'examples', name, 'package.json'), 'utf8'));

if (check) {
  let failed = 0;
  for (const name of examples) {
    const dependency = readExample(name).dependencies?.[pkg.name];
    const ok = dependency === `file:../artifacts/${expectedTgz}`;
    if (!ok) failed += 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} examples/${name}: ${pkg.name} -> ${dependency ?? '(missing)'}`);
  }
  process.exit(failed ? 1 : 0);
}

mkdirSync(artifacts, { recursive: true });
const packed = npm(['pack', '--pack-destination', artifacts], { cwd: root, encoding: 'utf8' }).trim().split('\n').pop();
if (packed !== expectedTgz) throw new Error(`npm pack produced ${packed}, expected ${expectedTgz}`);
console.log(`packed examples/artifacts/${packed}`);

for (const name of examples) {
  const dir = join(root, 'examples', name);
  const file = join(dir, 'package.json');
  const manifest = readExample(name);
  manifest.dependencies = { ...manifest.dependencies, [pkg.name]: `file:../artifacts/${packed}` };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  npm(['install', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: dir, stdio: 'inherit' });
  // Prove the fixture resolves the packed artifact, not a workspace copy.
  const probe = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `import { createAgentGateway } from ${JSON.stringify(pkg.name)}; console.log(typeof createAgentGateway);`],
    { cwd: dir, encoding: 'utf8' },
  ).trim();
  if (probe !== 'function') throw new Error(`${name}: packed artifact did not export createAgentGateway`);
  const resolved = join(dir, 'node_modules', ...pkg.name.split('/'), 'package.json');
  if (!existsSync(resolved)) throw new Error(`${name}: ${pkg.name} not installed`);
  const version = JSON.parse(readFileSync(resolved, 'utf8')).version;
  if (version !== pkg.version) throw new Error(`${name}: installed ${version}, expected ${pkg.version}`);
  console.log(`ok   examples/${name} consumes ${pkg.name}@${version} from ${relative(root, join(artifacts, packed))}`);
}

for (const entry of readdirSync(artifacts)) {
  if (entry.endsWith('.tgz') && entry !== packed) console.log(`note: stale artifact examples/artifacts/${entry} (safe to delete)`);
}
