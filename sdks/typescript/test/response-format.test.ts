import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectResponse, pickFields, type ResponseMode } from '../src/response-format.ts';

test('full is unchanged, compact maps only the returned value and never reruns the handler', () => {
  const full = Object.freeze({ id: 'a', quantity: 1, sliced: false, price: 10, image: 'bread.jpg' });
  let calls = 0;
  const compact = (item: typeof full) => {
    calls++;
    return { ...pickFields(item, ['id', 'quantity', 'sliced']), unitPriceCents: item.price * 100 };
  };
  for (const mode of [undefined, 'full'] as const) assert.equal(selectResponse(full, mode, compact), full);
  assert.equal(calls, 0);
  const short = selectResponse(full, 'compact', compact);
  assert.equal(short.unitPriceCents, 1000);
  assert.deepEqual(short, { id: 'a', quantity: 1, sliced: false, unitPriceCents: 1000 });
  assert.throws(() => selectResponse(full, 'other' as ResponseMode, compact), /mode/);
  assert.equal(calls, 1);
});

test('field selection is shallow and only copies own enumerable fields', () => {
  const item = Object.assign(Object.create({ inherited: 'ignored' }), { a: 0, b: { id: 7 }, c: false, d: null });
  Object.defineProperty(item, 'hidden', { value: true });
  const data = pickFields(item, ['a', 'b', 'c', 'd', 'hidden', 'inherited', 'unknown', 'a']);
  assert.deepEqual(data, { a: 0, b: { id: 7 }, c: false, d: null });
  assert.equal(data.b, item.b);
  assert.deepEqual(pickFields(item, []), {});
  const special = JSON.parse('{"__proto__":"ordinary","field":1}');
  assert.deepEqual(pickFields(special, ['__proto__']), JSON.parse('{"__proto__":"ordinary"}'));
});

test('the response projector does not convert a failed projection into a full response', () => {
  assert.throws(() => selectResponse({ value: 1 }, 'compact', () => { throw new Error('bad projection'); }), /bad projection/);
});
