import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const script = join(root, 'scripts', 'check-version.mjs');

// A scratch copy of just the three files the gate reads.
function fixture(pkgVersion: string, sourceVersion: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agentgate-version-gate-'));
  cpSync(join(root, 'package.json'), join(dir, 'package.json'));
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  pkg.version = pkgVersion;
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  lock.packages[''] .version = pkgVersion;
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'version.ts'), `export const VERSION = '${sourceVersion}';\n`);
  return dir;
}

test('the version gate passes when every source agrees', () => {
  const dir = fixture('9.9.9', '9.9.9');
  try {
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /all version sources agree on 9\.9\.9/);
    // Keep npm pack --json output parseable: the success line must not be stdout.
    assert.equal(result.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the version gate blocks packaging when src/version.ts disagrees with package.json', () => {
  const dir = fixture('9.9.9', '9.9.8');
  try {
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/version\.ts VERSION 9\.9\.8 != package\.json 9\.9\.9/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the version gate blocks packaging when the lockfile root disagrees with package.json', () => {
  const dir = fixture('9.9.9', '9.9.9');
  try {
    const lockPath = join(dir, 'package-lock.json');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.packages[''].version = '9.9.7';
    writeFileSync(lockPath, JSON.stringify(lock));
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /package-lock\.json root version 9\.9\.7 != package\.json 9\.9\.9/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
