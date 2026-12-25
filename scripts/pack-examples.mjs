// Pack the workspace into one tarball and point both consumer examples at it,
// so the fixtures always consume exactly the artifact that would be published.
//
//   node scripts/pack-examples.mjs          pack, rewrite package.json, install
//   node scripts/pack-examples.mjs --check  verify the examples consume the current version
//
// The tarball lands in examples/artifacts/ (git-ignored); the examples'
// package.json files are updated to file:../artifacts/<name>.tgz.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// npm is npm.cmd on Windows: run it through the shell there.
const npm = (args, options) => execFileSync('npm', args, { shell: process.platform === 'win32', ...options });
const examples = ['express', 'next'];
const sdkRoot = join(root, 'sdks', 'typescript');
const artifacts = join(root, 'examples', 'artifacts');
const pkg = JSON.parse(readFileSync(join(sdkRoot, 'package.json'), 'utf8'));
const expectedTgz = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
const check = process.argv.includes('--check');

const readExample = (name) => JSON.parse(readFileSync(join(root, 'examples', name, 'package.json'), 'utf8'));

const sha512 = (data) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// Every regular file under dir, keyed by its path relative to dir.
function treeHashes(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.set(relative(dir, full).split('\\').join('/'), sha256(readFileSync(full)));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

if (check) {
  const scratch = mkdtempSync(join(tmpdir(), 'agentgate-pack-check-'));
  const failures = [];
  try {
    // One fresh pack of the current tree: the single artifact every example must consume.
    npm(['pack', '--pack-destination', scratch], { cwd: sdkRoot });
    const tarball = join(scratch, expectedTgz);
    if (!existsSync(tarball)) throw new Error(`npm pack did not produce ${expectedTgz}`);
    const integrity = sha512(readFileSync(tarball));
    console.log(`pack ${expectedTgz} ${integrity}`);

    // Extract it once: the installed copies are compared against these exact bytes.
    execFileSync('tar', ['-xzf', expectedTgz], { cwd: scratch });
    const packed = treeHashes(join(scratch, 'package'));

    const cachedArtifact = join(artifacts, expectedTgz);
    if (existsSync(cachedArtifact)) {
      const cached = sha512(readFileSync(cachedArtifact));
      if (cached !== integrity) failures.push(`examples/artifacts/${expectedTgz} is stale (${cached}) - rerun node scripts/pack-examples.mjs`);
    }

    for (const name of examples) {
      const dir = join(root, 'examples', name);
      const manifest = readExample(name);
      const dependency = manifest.dependencies?.[pkg.name];
      const expectedDependency = `file:../artifacts/${expectedTgz}`;
      if (dependency !== expectedDependency) failures.push(`examples/${name}: ${pkg.name} -> ${dependency ?? '(missing)'} (expected ${expectedDependency})`);
      for (const [key, value] of Object.entries(manifest.dependencies ?? {})) {
        if (key !== pkg.name && typeof value === 'string' && value.startsWith('file:') && !value.startsWith('file:../artifacts/')) {
          failures.push(`examples/${name}: legacy local dependency ${key} -> ${value}`);
        }
      }
      const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const locked = lock.packages?.[`node_modules/${pkg.name}`];
      if (!locked) failures.push(`examples/${name}: lockfile has no ${pkg.name} entry`);
      else {
        if (locked.version !== pkg.version) failures.push(`examples/${name}: lockfile has version ${locked.version}`);
        if (locked.integrity !== undefined && locked.integrity !== integrity) failures.push(`examples/${name}: stale local tarball checksum`);
        if (locked.resolved !== expectedDependency) failures.push(`examples/${name}: lockfile resolves ${locked.resolved}`);
      }
      const installedDir = join(dir, 'node_modules', ...pkg.name.split('/'));
      if (!existsSync(join(installedDir, 'package.json'))) failures.push(`examples/${name}: ${pkg.name} is not installed`);
      else {
        const installed = treeHashes(installedDir);
        for (const [file, hash] of packed) if (installed.get(file) !== hash) failures.push(`examples/${name}: installed ${file} differs from the pack`);
        for (const file of installed.keys()) if (!packed.has(file)) failures.push(`examples/${name}: installed ${file} is not in the pack`);
        const probe = execFileSync(process.execPath, ['--input-type=module', '-e',
          `import { createAgentGateway, jwtAuthenticator, introspectionAuthenticator } from ${JSON.stringify(pkg.name)}; console.log([createAgentGateway, jwtAuthenticator, introspectionAuthenticator].map((f) => typeof f).join(','));`],
          { cwd: dir, encoding: 'utf8' }).trim();
        if (probe !== 'function,function,function') failures.push(`examples/${name}: entry probe returned ${probe}`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const failure of failures) console.log(`FAIL ${failure}`);
  if (!failures.length) console.log(`ok   ${examples.length}/${examples.length} examples consume ${pkg.name}@${pkg.version} with matching integrity and contents`);
  process.exit(failures.length ? 1 : 0);
}

mkdirSync(artifacts, { recursive: true });
const packed = npm(['pack', '--pack-destination', artifacts], { cwd: sdkRoot, encoding: 'utf8' }).trim().split('\n').pop();
if (packed !== expectedTgz) throw new Error(`npm pack produced ${packed}, expected ${expectedTgz}`);
console.log(`packed examples/artifacts/${packed}`);

for (const name of examples) {
  const dir = join(root, 'examples', name);
  const file = join(dir, 'package.json');
  const manifest = readExample(name);
  manifest.dependencies = { ...manifest.dependencies, [pkg.name]: `file:../artifacts/${packed}` };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  // npm treats an unchanged file: spec as satisfied and never re-extracts a
  // changed tarball, so the old copy AND its lockfile entry must go before
  // installing the new one (otherwise the pinned old integrity wins).
  rmSync(join(dir, 'node_modules', ...pkg.name.split('/')), { recursive: true, force: true });
  const lockPath = join(dir, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    delete lock.packages?.[`node_modules/${pkg.name}`];
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }
  npm(['install', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: dir, stdio: 'inherit' });
  // This file: artifact is rebuilt per checkout. npm tar metadata (including
  // modes) differs across platforms. Keep registry integrity pins intact.
  // --check compares the fresh tarball and every installed file independently.
  const installedLock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const local = installedLock.packages?.[`node_modules/${pkg.name}`];
  if (local?.resolved !== manifest.dependencies[pkg.name] || local.version !== pkg.version) {
    throw new Error(`examples/${name}: unexpected local tarball resolution`);
  }
  delete local.integrity;
  writeFileSync(lockPath, JSON.stringify(installedLock, null, 2)+'\n');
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
