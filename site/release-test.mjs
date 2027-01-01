import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { documentationBuild } from './release.mjs';

test('release labels follow all five SDKs while the API reference follows TypeScript', t => {
  const root = mkdtempSync(join(tmpdir(), 'agentgate-site-version-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const git = (...args) => execFileSync('git', args, {cwd:root,stdio:'pipe'});
  git('init', '-q');
  const src = join(root, 'sdks', 'typescript', 'src');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'gateway.ts'), 'export const setting = 1;\n');
  git('add', '.');
  git('-c','user.name=AgentGate','-c','user.email=ci@example.org','-c','commit.gpgsign=false','commit','-m','fixture');
  assert.equal(documentationBuild(root, '4.0.0').label, 'Unreleased');
  git('tag', 'v4.0.0-dev.1');
  assert.equal(documentationBuild(root, '4.0.0-dev.1').released, false);
  git('tag', 'v4.0.0');
  writeFileSync(join(root, 'README.md'), 'Docs only\n');
  const release = documentationBuild(root, '4.0.0');
  assert.equal(release.label, 'v4.0.0 · Latest');
  assert.equal(release.ref, 'v4.0.0');
  assert.equal(documentationBuild(root, '4.1.0').label, 'Unreleased · after v4.0.0');
  for (const [language, path] of [
    ['Python', 'python/src/agentgate_connect/gateway.py'],
    ['.NET', 'dotnet/AgentGate.Connect/AgentGateway.cs'],
    ['.NET', 'dotnet/DoctorCli/Program.cs'],
    ['Go', 'go/gateway/governance.schema.json'],
    ['Go', 'go/cmd/agentgate-doctor-go/main.go'],
    ['Rust', 'rust/Cargo.toml'],
    ['Rust', 'rust/src/lib.rs'],
  ]) {
    const file = join(root, 'sdks', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'added\n');
    const preview = documentationBuild(root, '4.0.0');
    assert.equal(preview.released, false, path);
    assert.deepEqual(preview.changed, [language]);
    assert.equal(preview.typescriptReleased, true);
    assert.equal(preview.ref, 'v4.0.0');
    rmSync(file);
  }
  writeFileSync(join(root,'sdks','go','gateway','tools_test.go'), 'test\n');
  writeFileSync(join(root,'sdks','rust','README.md'), 'Documentation only\n');
  assert.equal(documentationBuild(root, '4.0.0').released, true);
  writeFileSync(join(src,'additional.ts'), 'export {};\n');
  assert.equal(documentationBuild(root, '4.0.0').released, false);
  rmSync(join(src,'additional.ts'));
  writeFileSync(join(src,'gateway.ts'), 'export const setting = 2;\n');
  const edited = documentationBuild(root, '4.0.0');
  assert.equal(edited.released, false);
  assert.deepEqual(edited.changed, ['TypeScript']);
  assert.equal(edited.typescriptReleased, false);
  assert.equal(edited.ref, edited.commit);
  git('add', '.');
  git('-c','user.name=AgentGate','-c','user.email=ci@example.org','-c','commit.gpgsign=false','commit','-m','development');
  assert.equal(documentationBuild(root, '4.0.0').released, false);
});
