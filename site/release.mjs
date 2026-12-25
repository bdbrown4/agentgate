// Release tags provide historical Markdown only. Nothing from a tag is executed.
import { execFileSync, spawnSync } from 'node:child_process';

const sdk = 'sdks/typescript';

export function documentationBuild(root, version) {
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
  const commit = git('rev-parse', '--verify', 'HEAD');
  const tags = git('tag', '--list', 'v*', '--sort=-v:refname').split(/\r?\n/)
    .filter(t => /^v\d+\.\d+\.\d+$/.test(t)).map(t => t.slice(1));
  const paths = ['src', 'bin', 'package.json', 'tsconfig.json', 'tsconfig.build.json'].map(f => sdk+'/'+f);
  const tag = 'v' + version;
  let released = false;
  if (tags.includes(version)) {
    const result = spawnSync('git', ['diff', '--quiet', '--no-ext-diff', 'refs/tags/'+tag, '--', ...paths], {cwd:root});
    if (![0, 1].includes(result.status)) throw new Error('Cannot compare TypeScript sources with '+tag);
    released = result.status === 0 && !git('ls-files', '--others', '--exclude-standard', '--', ...paths);
  }
  const previous = tags[0];
  const label = released ? tag + (previous === version ? ' · Latest' : ' · Release') :
    'Unreleased' + (previous ? ' · after v' + previous : '');
  return {commit, tags, released, previous, label, ref: released ? tag : commit};
}
