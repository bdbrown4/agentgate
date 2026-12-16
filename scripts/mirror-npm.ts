// The public npm registry is the approval boundary. Never rebuild from main.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const name = '@bdbrown4/agentgate';
const repository = 'git+https://github.com/bdbrown4/agentgate.git';
const target = 'https://npm.pkg.github.com';
type Release = {
  name: string; version: string; gitHead: string; repository: { url: string };
  dist: { tarball: string; integrity: string; shasum: string };
};
type Source = { versions: Record<string, Release>; 'dist-tags': { latest: string } };
type Mirror = {
  versions: Record<string, { dist: { shasum?: string; integrity?: string } }>;
  'dist-tags': { latest?: string };
};

export function plan(source: Source, published: Mirror, tagCommit: (version: string) => string) {
  const missing: Release[] = [];
  for (const [version, release] of Object.entries(source.versions)) {
    if (Number.parseInt(version, 10) < 3 || version.startsWith('3.0.0-')) continue;
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || release.version !== version ||
        release.name !== name || release.repository?.url !== repository ||
        release.dist.tarball !== 'https://registry.npmjs.org/' + name + '/-/agentgate-' + version + '.tgz' ||
        !/^[0-9a-f]{40}$/.test(release.gitHead) || tagCommit(version) !== release.gitHead) {
      throw Error('Unmatched npm release or Git tag for ' + version);
    }
    const prior = published.versions[version];
    if (!prior) missing.push(release);
    else if (!(prior.dist.integrity || prior.dist.shasum) ||
        (prior.dist.integrity && prior.dist.integrity !== release.dist.integrity) ||
        (prior.dist.shasum && prior.dist.shasum !== release.dist.shasum)) {
      throw Error('GitHub Packages has different bytes for ' + version);
    }
  }
  return missing;
}

export function verifyBytes(archive: Buffer, release: Release) {
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  if (release.dist.integrity !== integrity || createHash('sha1').update(archive).digest('hex') !== release.dist.shasum) {
    throw Error('Checksum mismatch for ' + release.version);
  }
}

async function download(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error('npm returned HTTP ' + response.status);
  return response;
}

// Read the full version list. npm view can resolve a wildcard to just latest.
async function listMirror(): Promise<Mirror> {
  const response = await fetch(target + '/@bdbrown4%2fagentgate', {
    headers: { authorization: 'Bearer ' + process.env.NODE_AUTH_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404) return { versions: {}, 'dist-tags': {} };
  if (!response.ok) throw Error('GitHub Packages returned HTTP ' + response.status);
  return response.json();
}

async function main() {
  const publish = process.argv[2] === '--publish';
  if (publish && (process.env.GITHUB_REPOSITORY !== 'bdbrown4/agentgate' ||
      process.env.GITHUB_REF !== 'refs/heads/main' || !process.env.NODE_AUTH_TOKEN)) {
    throw Error('Use the GitHub Packages mirror workflow on main');
  }
  const source: Source = await (await download('https://registry.npmjs.org/@bdbrown4%2fagentgate')).json();
  const tagCommit = (version: string) => execFileSync('git', ['rev-parse', '--verify',
    'refs/tags/v' + version + '^{commit}'], { encoding: 'utf8' }).trim();
  const before: Mirror = publish ? await listMirror() : { versions: {}, 'dist-tags': {} };
  const releases = plan(source, before, tagCommit);
  const latest = source['dist-tags'].latest;
  const scratch = mkdtempSync(join(tmpdir(), 'agentgate-mirror-'));
  try {
    for (const release of releases) {
      const { version, dist } = release;
      const archive = Buffer.from(await (await download(dist.tarball)).arrayBuffer());
      verifyBytes(archive, release);
      const file = join(scratch, 'agentgate-' + version + '.tgz');
      writeFileSync(file, archive);
      const pkg = JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' }));
      if (pkg.name !== name || pkg.version !== version || pkg.repository?.url !== repository ||
          pkg.publishConfig?.registry || pkg.publishConfig?.[name.split('/')[0] + ':registry']) {
        throw Error('Unexpected tarball manifest for ' + version);
      }
      console.log('Verified', name, version, dist.integrity);
      if (!publish) continue;
      execFileSync('npm', ['publish', file, '--ignore-scripts', '--registry=' + target,
        '--tag', version === latest ? 'latest' : 'backfill'], { cwd: scratch, stdio: 'inherit' });
    }
    if (!publish) return;
    let after = before;
    if (releases.length) {
      for (let attempt = 0; attempt < 6; attempt++) {
        await delay(3000);
        after = await listMirror();
        if (!plan(source, after, tagCommit).length) break;
      }
      if (plan(source, after, tagCommit).length) throw Error('Mirror missing published versions');
    }
    // A backfilled release must never supersede npm's current latest.
    if (source.versions[latest] && after.versions[latest] && after['dist-tags'].latest !== latest) {
      execFileSync('npm', ['dist-tag', 'add', name + '@' + latest, 'latest', '--registry=' + target],
        { cwd: scratch, stdio: 'inherit' });
      if ((await listMirror())['dist-tags'].latest !== latest) throw Error('Mirror latest tag mismatch');
    }
    console.log('Verified GitHub Packages mirror. Copied', releases.length, 'release(s).');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
