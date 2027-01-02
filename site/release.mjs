// Tags provide historical Markdown only. Nothing from a tag is executed.
import { execFileSync } from 'node:child_process';

// The guide archive follows the repository's v* tags. Native SDKs have
// independent package versions, so source changes are compared by path.
const shipped = [
  ['TypeScript', /^sdks\/typescript\/(?:src\/|bin\/|package\.json$|tsconfig(?:\.build)?\.json$)/],
  ['Python', /^sdks\/python\/(?:src\/|pyproject\.toml$)/],
  ['.NET', /^sdks\/dotnet\/(?:AgentGate\.Connect|DoctorCli)\//],
  ['Go', /^sdks\/go\/(?!examples\/)(?!.*_test\.go$)/],
  ['Rust', /^sdks\/rust\/(?:src\/|Cargo\.(?:toml|lock)$|build\.rs$)/],
];

function changedSdks(git, tag) {
  // Include deletions, additions and local files a developer hasn't staged.
  const tracked = git('diff', '--name-only', '-z', '--no-ext-diff', '--no-renames', 'refs/tags/' + tag, '--', 'sdks/');
  const added = git('ls-files', '-z', '--others', '--exclude-standard', '--', 'sdks/');
  const files = (tracked + added).split('\0').filter(path => path && !path.endsWith('.md'));
  return shipped.filter(([, pattern]) => files.some(path => pattern.test(path))).map(([name]) => name);
}

export function documentationBuild(root, version) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = git('rev-parse', '--verify', 'HEAD');
  const tags = git('tag', '--list', 'v*', '--sort=-v:refname').split(/\r?\n/)
    .filter(t => /^v\d+\.\d+\.\d+$/.test(t)).map(t => t.slice(1));
  const tag = 'v' + version;
  const tagged = tags.includes(version);
  const changed = tagged ? changedSdks(git, tag) : [];
  const released = tagged && changed.length === 0;
  const typescriptReleased = tagged && !changed.includes('TypeScript');
  const previous = tags[0];
  const label = released ? tag + (previous === version ? ' · Latest' : ' · Release') :
    'Unreleased' + (previous ? ' · after v' + previous : '');
  const scope = changed.length ? ' for ' + new Intl.ListFormat('en').format(changed) : '';
  return { commit, tags, released, previous, label, changed, scope, typescriptReleased, ref: typescriptReleased ? tag : commit };
}
