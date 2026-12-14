// Regressions for the direct ToolPolicy API (recheck finding TOOLPOLICY,
// independently constructed from src/policy.ts 58, 105-111 and 140-176):
// a targeted revoke must not drop unrelated wildcard rules; a read-only grant
// must never cover a tool the policy cannot classify as a read; and permission
// plus consumption must be one atomic step, so simultaneous calls can take the
// last use exactly once. These fail against 2.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolPolicy, policyPresets } from '../src/policy.ts';
import type { Principal } from '../src/types.ts';

const alice: Principal = { id: 'key:alice', name: 'alice', scopes: [], anonymous: false };

test('TOOLPOLICY: a targeted revoke preserves unrelated wildcard rules', () => {
  const policy = new ToolPolicy([
    { effect: 'allow', tool: '*' },
    { effect: 'allow', tool: 'search' },
  ]);
  assert.equal(policy.revoke('search'), 1, 'only the exact rule is revoked');
  assert.equal(policy.decide('quote', alice).effect, 'allow', 'the wildcard rule is untouched');
  assert.equal(policy.decide('search', alice).effect, 'allow', 'the wildcard still covers the revoked tool');
  assert.equal(policy.revoke('*'), 1, 'revoke("*") clears the wildcard rules');
  assert.equal(policy.decide('quote', alice).effect, 'ask');
});

test('TOOLPOLICY: a read-only grant never covers an unclassified write', () => {
  // No classification exists: the read-only rule must match nothing.
  const unclassified = new ToolPolicy([policyPresets.readOnly('*')]);
  assert.notEqual(unclassified.decide('delete_account', alice).effect, 'allow', 'fail closed without a classifier');
  // With a classifier it grants reads - and only reads.
  const classified = new ToolPolicy([policyPresets.readOnly('*')], {
    isReadOnly: (tool) => tool === 'search',
  });
  assert.equal(classified.decide('search', alice).effect, 'allow');
  assert.notEqual(classified.decide('delete_account', alice).effect, 'allow');
});

test('TOOLPOLICY: authorize is the single consuming gate', () => {
  const policy = new ToolPolicy([policyPresets.bounded(1, 'quote')]);
  assert.equal(typeof policy.authorize, 'function', 'the fused authorize() exists');
  const first = policy.authorize('quote', alice);
  assert.deepEqual([first.effect, first.consumed], ['allow', true]);
  const second = policy.authorize('quote', alice);
  assert.notEqual(second.effect, 'allow', 'the second call gets no permission after the use is spent');
  assert.equal(second.consumed, false);
  assert.equal(policy.decide('quote', alice).reason, 'default', 'decide() never consumed anything on its own');
});

test('TOOLPOLICY: simultaneous calls can take the last use exactly once', async () => {
  const policy = new ToolPolicy([policyPresets.bounded(1, 'quote')]);
  let effects = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      await Promise.resolve(); // interleave the tasks
      if (policy.authorize('quote', alice).effect === 'allow') effects += 1;
    }),
  );
  assert.equal(effects, 1, 'ten simultaneous calls, one permitted effect');
});

test('TOOLPOLICY: consume accounts the effective rule only', () => {
  const policy = new ToolPolicy([policyPresets.allowOnce('*'), policyPresets.allowOnce('quote')]);
  // The exact rule is the effective one for 'quote'; the wildcard keeps its use.
  assert.equal(policy.consume('quote', alice), true);
  assert.equal(policy.consume('other', alice), true, 'the wildcard rule was not spent by the quote call');
  const exact = policyPresets.allowOnce('quote');
  const exhausted = new ToolPolicy([policyPresets.allowOnce('*'), exact]);
  exhausted.consume('quote', alice);
  assert.equal(exhausted.consume('quote', alice, exact), false, 'the rule the caller was authorized by is spent');
});

test('TOOLPOLICY: a paused policy consumes nothing', () => {
  const policy = new ToolPolicy([policyPresets.bounded(5, 'quote')]);
  policy.pause();
  assert.equal(policy.consume('quote', alice), false, 'pause stops consumption too');
  policy.resume();
  assert.equal(policy.consume('quote', alice), true);
});
