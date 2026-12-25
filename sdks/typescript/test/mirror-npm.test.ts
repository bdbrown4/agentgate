import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { plan, verifyBytes } from '../../../scripts/mirror-npm.ts';

const bytes = Buffer.from('published fixture');
const head = 'a'.repeat(40);
function release(version: string) {
  return {
    name: '@bdbrown4/agentgate', version, gitHead: head,
    repository: { url: 'git+https://github.com/bdbrown4/agentgate.git' },
    dist: {
      tarball: 'https://registry.npmjs.org/@bdbrown4/agentgate/-/agentgate-' + version + '.tgz',
      integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
      shasum: createHash('sha1').update(bytes).digest('hex'),
    },
  };
}
const first = release('3.0.0');
const source = {
  versions: { '2.9.0': release('2.9.0'), '3.0.0': first, '3.0.1': release('3.0.1'), '3.1.0': release('3.1.0') },
  'dist-tags': { latest: '3.1.0' },
};
const empty = { versions: {}, 'dist-tags': {} };

test('mirror considers all published releases since 3.0.0, ignoring unreleased tags and older packages', () => {
  const tags: string[] = [];
  const missing = plan(source, empty, version => { tags.push(version); return head; });
  assert.deepEqual(tags, ['3.0.0', '3.0.1', '3.1.0']);
  assert.deepEqual(missing.map(row => row.version), tags);
});

test('mirror recovers gaps and leaves a synchronized registry alone', () => {
  const partial = { ...source, versions: { '3.1.0': release('3.1.0'), '3.0.0': first } };
  assert.deepEqual(plan(source, partial, () => head), [source.versions['3.0.1']]);
  assert.deepEqual(plan(source, source, () => head), []);
});

test('mirror refuses mismatched tags, repositories, tarball locations and conflicting registry bytes', () => {
  assert.throws(() => plan(source, empty, () => 'b'.repeat(40)), /Git tag/);
  for (const bad of [
    { ...first, name: 'other' },
    { ...first, repository: { url: 'https://example.org/different' } },
    { ...first, dist: { ...first.dist, tarball: 'https://example.org/other.tgz' } },
  ]) {
    assert.throws(() => plan({ ...source, versions: { '3.0.0': bad } }, empty, () => head), /Unmatched/);
  }
  for (const dist of [{}, { shasum: 'different' }, { ...first.dist, integrity: 'different' }]) {
    assert.throws(() => plan(source, { ...empty, versions: { '3.0.0': { dist } } }, () => head), /different bytes/);
  }
});

test('mirror checks both published digests on the original archive', () => {
  verifyBytes(bytes, first);
  assert.throws(() => verifyBytes(Buffer.from('rebuilt fixture'), first), /Checksum/);
  assert.throws(() => verifyBytes(bytes, { ...first, dist: { ...first.dist, shasum: '' } }), /Checksum/);
});
