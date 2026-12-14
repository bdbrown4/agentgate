// Tests for the tool policy layer: presets, precedence, expiry, bounded uses,
// per-principal limits and pause/revoke.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolPolicy, policyPresets } from '../src/policy.ts';
import type { Principal } from '../src/types.ts';

const alice: Principal = { id: 'key:alice', name: 'alice', scopes: ['tools:write'], anonymous: false };
const bob: Principal = { id: 'key:bob', name: 'bob', scopes: [], anonymous: false };

test('no rules means the default effect (ask)', () => {
  const policy = new ToolPolicy();
  assert.equal(policy.decide('quote', alice).effect, 'ask');
  assert.equal(policy.decide('quote', alice).reason, 'default');
  const permissive = new ToolPolicy([], { defaultEffect: 'allow' });
  assert.equal(permissive.decide('quote', alice).effect, 'allow');
});

const reads = { isReadOnly: (tool: string) => tool === 'search' || tool === 'quote' };

test('read-only allows classified reads and denied refuses', () => {
  const policy = new ToolPolicy(
    [policyPresets.readOnly('search'), policyPresets.denied('delete')],
    reads,
  );
  assert.deepEqual([policy.decide('search', alice).effect, policy.decide('delete', alice).effect], ['allow', 'deny']);
});

test('an explicit deny beats an allow, exact match beats wildcard, and an earlier rule wins a tie', () => {
  const policy = new ToolPolicy([policyPresets.readOnly('*'), policyPresets.denied('delete')], reads);
  assert.equal(policy.decide('delete', alice).effect, 'deny');

  const ordered = new ToolPolicy([policyPresets.askEveryTime('quote'), policyPresets.readOnly('quote')], reads);
  assert.equal(ordered.decide('quote', alice).effect, 'ask'); // earlier rule wins the tie
});

test('allow-once and bounded rules run out after their uses', () => {
  const policy = new ToolPolicy([policyPresets.allowOnce('quote')]);
  assert.equal(policy.decide('quote', alice).effect, 'allow');
  policy.consume('quote', alice);
  assert.equal(policy.decide('quote', alice).effect, 'ask'); // rule spent -> default

  const bounded = new ToolPolicy([policyPresets.bounded(2, 'quote')]);
  bounded.consume('quote', alice);
  assert.equal(bounded.decide('quote', alice).reason, 'allowed');
  bounded.consume('quote', alice);
  assert.equal(bounded.decide('quote', alice).reason, 'default');
});

test('per-principal limits are counted per identity', () => {
  const policy = new ToolPolicy([{ effect: 'allow', tool: 'quote', perPrincipal: 1 }]);
  policy.consume('quote', alice);
  assert.equal(policy.decide('quote', alice).reason, 'default');
  assert.equal(policy.decide('quote', bob).reason, 'allowed');
});

test('a time-limited rule expires at its deadline', () => {
  let now = 1_000;
  const policy = new ToolPolicy([{ effect: 'allow', tool: 'quote', expiresAt: 2_000 }], { now: () => now });
  assert.equal(policy.decide('quote', alice).effect, 'allow');
  now = 2_000;
  assert.equal(policy.decide('quote', alice).effect, 'ask');
});

test('scope-gated rules only match principals holding every scope', () => {
  const policy = new ToolPolicy([{ effect: 'allow', tool: 'quote', scopes: ['tools:write'] }]);
  assert.equal(policy.decide('quote', alice).effect, 'allow');
  assert.equal(policy.decide('quote', bob).effect, 'ask');
});

test('pause denies everything immediately and resume restores it', () => {
  const policy = new ToolPolicy([policyPresets.readOnly('*')], reads);
  policy.pause();
  assert.deepEqual([policy.decide('search', alice).effect, policy.decide('search', alice).reason], ['deny', 'paused']);
  policy.resume();
  assert.equal(policy.decide('search', alice).effect, 'allow');
});

test('revoke drops the rules for a tool immediately', () => {
  const policy = new ToolPolicy([policyPresets.readOnly('search'), policyPresets.readOnly('quote')], reads);
  assert.equal(policy.revoke('search'), 1);
  assert.equal(policy.decide('search', alice).effect, 'ask');
  assert.equal(policy.decide('quote', alice).effect, 'allow');
  assert.equal(policy.revoke(), 1);
  assert.equal(policy.rules().length, 0);
});
