// A conformance kit for extension authors: run it against your own
// StateStore implementation (and your plugin) before shipping it.
//
//   node --experimental-strip-types examples/extension/conformance/run.ts
//
// or from a test:
//
//   import { checkStore } from './examples/extension/conformance/state-store-conformance.ts';
//   const result = await checkStore('my-store', myStore);
//   assert.deepEqual(result.failures, []);
//
// Every check is a documented line of the StateStore contract. The kit
// collects all failures instead of stopping at the first one.
import type { StateStore } from '../../../src/state.ts';

export interface ConformanceResult {
  name: string;
  passed: number;
  failures: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function checkStore(name: string, store: StateStore, options: { expiry?: boolean } = {}): Promise<ConformanceResult> {
  const result: ConformanceResult = { name, passed: 0, failures: [] };
  const eq = (actual: unknown, expected: unknown, label: string) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      result.failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    } else {
      result.passed += 1;
    }
  };
  const ok = (value: boolean, label: string) => eq(value, true, label);

  await store.clear();
  eq(await store.get('missing'), undefined, 'get of a missing key is undefined');

  await store.set('k', { n: 1 });
  eq(await store.get('k'), { n: 1 }, 'set/get round-trips a JSON value');
  await store.set('k', { n: 2 });
  eq(await store.get('k'), { n: 2 }, 'set overwrites');
  await store.delete('k');
  eq(await store.get('k'), undefined, 'delete removes');

  eq(await store.incr('counter', 60), 1, 'incr creates at 1');
  eq(await store.incr('counter', 60), 2, 'incr increments');
  eq(await store.get('counter'), 2, 'incr is visible through get');

  await store.set('once', 'value');
  eq(await store.take('once'), 'value', 'take returns the value');
  eq(await store.take('once'), undefined, 'take is single use');

  await store.set('race', 'only-one');
  const takes = await Promise.all([store.take('race'), store.take('race')]);
  eq(takes.filter((value) => value === 'only-one').length, 1, 'concurrent takes hand out one value');

  await store.set('p:a', 1);
  await store.set('p:b', 2);
  await store.set('q:a', 3);
  eq(await store.list('p:'), ['p:a', 'p:b'], 'list filters by prefix, sorted');

  if (store.compareAndSet) {
    ok(!(await store.compareAndSet('cas', undefined, 'created')), 'compareAndSet cannot create a missing key (guard creation with incr)');
    await store.set('cas', 'one');
    ok(await store.compareAndSet('cas', 'one', 'two'), 'compareAndSet replaces the expected value');
    ok(!(await store.compareAndSet('cas', 'one', 'three')), 'compareAndSet refuses a stale expectation');
    eq(await store.get('cas'), 'two', 'the winning value is stored');
    const winners = await Promise.all([
      store.compareAndSet('cas', 'two', 'a'),
      store.compareAndSet('cas', 'two', 'b'),
    ]);
    eq(winners.filter(Boolean).length, 1, 'concurrent compareAndSet has one winner');
  }

  eq(typeof store.takeIsAtomic, 'boolean', 'takeIsAtomic is declared');

  if (options.expiry) {
    await store.set('short', 'lived', 1);
    await sleep(1_100);
    eq(await store.get('short'), undefined, 'a value expires after its ttl');
  }

  await store.clear();
  eq(await store.list(), [], 'clear removes everything');
  return result;
}
