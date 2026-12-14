import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MemoryStore } from '../src/state.ts';

/**
 * W4: MemoryStore expiry is bounded.
 * - Expired records are released without scanning every stored key and
 *   without a read/list/clear of each expired key.
 * - Cleanup runs while the process is idle, and never keeps it alive.
 * - Keys refreshed or replaced are not swept early; keys without a TTL are
 *   never swept.
 */

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test('5,000 short-lived entries are released before any read, list or clear', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  for (let i = 0; i < 5_000; i++) await store.set(`k${i}`, i, 60);
  assert.equal(store.retainedEntries, 5_000);

  c.advance(61_000);
  // Inspect retention only: no get, no list, no clear.
  assert.equal(store.retainedEntries, 5_000, 'expiry must not depend on reads');
  const removed = store.prune();
  assert.equal(removed, 5_000);
  assert.equal(store.retainedEntries, 0);
});

test('cleanup cost follows expired entries, not all stored entries', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  for (let i = 0; i < 2_000; i++) await store.set(`long${i}`, i, 3_600);
  for (let i = 0; i < 50; i++) await store.set(`short${i}`, i, 10);
  c.advance(11_000);
  assert.equal(store.prune(), 50);
  assert.equal(store.retainedEntries, 2_000);
  // The long-lived keys remain readable.
  assert.equal(await store.get('long1999'), 1999);
});

test('expired entries are released while the process is idle', async () => {
  const store = new MemoryStore({ pruneIntervalMs: 5 });
  try {
    await store.set('idle', 1, 0.02);
    await store.set('keeper', 2);
    assert.equal(store.retainedEntries, 2);
    await new Promise((r) => setTimeout(r, 60));
    // No operation was performed between the write and this inspection.
    assert.equal(store.retainedEntries, 1);
  } finally {
    store.dispose();
  }
});

test('keys without a TTL are never swept', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  await store.set('forever', 'x');
  c.advance(10 ** 9);
  assert.equal(store.prune(), 0);
  assert.equal(await store.get('forever'), 'x');
});

test('refreshing a key keeps the fixed-window contract', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  await store.set('n', 1, 100);
  c.advance(50_000);
  assert.equal(await store.incr('n'), 2);
  // incr keeps the original deadline (fixed window), it does not extend it.
  c.advance(50_001);
  assert.equal(await store.get('n'), undefined);
  assert.equal(store.prune(), 0);
});

test('compareAndSet without a ttl keeps the deadline; an explicit ttl replaces it', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  await store.set('slug', 'a', 100);
  assert.equal(await store.compareAndSet('slug', 'a', 'b'), true);
  c.advance(60_000);
  assert.equal(store.prune(), 0, 'the kept deadline must not be swept early');
  assert.equal(await store.get('slug'), 'b');

  assert.equal(await store.compareAndSet('slug', 'b', 'c', 10), true);
  c.advance(10_001);
  assert.equal(store.retainedEntries, 1);
  assert.equal(store.prune(), 1);
  assert.equal(store.retainedEntries, 0);
});

test('a stale deadline never removes a key that was overwritten or refreshed', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  await store.set('k', 'short', 10);
  await store.set('k', 'long', 1_000);
  c.advance(11_000);
  assert.equal(store.prune(), 0);
  assert.equal(await store.get('k'), 'long');

  // delete + prune must not resurrect anything from stale heap items.
  await store.delete('k');
  c.advance(10 ** 6);
  assert.equal(store.prune(), 0);
  assert.equal(await store.get('k'), undefined);
});

test('clear drops retention and the deadline index together', async () => {
  const c = clock();
  const store = new MemoryStore({ now: c.now, pruneIntervalMs: 0 });
  for (let i = 0; i < 100; i++) await store.set(`k${i}`, i, 10);
  await store.clear();
  assert.equal(store.retainedEntries, 0);
  c.advance(20_000);
  assert.equal(store.prune(), 0);
});

test('the idle sweep timer never keeps the process alive', () => {
  const script = [
    "import { MemoryStore } from './src/state.ts';",
    "new MemoryStore();",
    "console.log('done');",
  ].join('\n');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]):/, '$1:'),
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /done/);
});
