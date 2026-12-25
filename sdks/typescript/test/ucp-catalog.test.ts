import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCatalog, UcpCatalogError, type UcpCatalogProduct } from '../src/ucp/catalog.ts';

const plain = { id: 'loaf:plain', title: 'Plain', amount: 500, currency: 'USD', available: true };
const loaf: UcpCatalogProduct = {
  id: 'loaf', title: 'Sourdough', description: 'Fresh loaf.', url: 'https://shop.example/loaf',
  image: 'https://shop.example/image.jpg', categories: ['Bread'],
  variants: [
    { ...plain, options: [{ name: 'Slicing', label: 'Whole' }] },
    { ...plain, id: 'loaf:cut', title: 'Cut', amount: 550, available: false,
      options: [{ name: 'Slicing', label: 'Sliced' }] },
  ],
};
const bun = { id: 'bun', title: 'Bun', categories: ['Bread'], variants: [{ ...plain, id: 'bun:1', amount: 300 }] };
const catalog = () => [loaf, bun];
type Detail = {
  selected: unknown[];
  options: unknown[];
  variants: { id: string; availability: { available: boolean } }[];
};

test('UCP search passes only the trimmed query and signal, projects public facts and features one variant', async () => {
  const signal = new AbortController().signal;
  const response = await runCatalog((params, s) => {
    assert.deepEqual(params, { query: 'sourdough' });
    assert.equal(s, signal);
    return [{ ...loaf, cost: 125, variants: loaf.variants.map(v => ({
      ...v, stock: 100, options: v.options!.map(o => ({ ...o, private: true })),
    })) }];
  }, 'search_catalog', {
    query: '  sourdough ', context: { language: 'en', currency: 'USD' },
    signals: { 'com.example': {} }, attribution: {},
  }, signal);
  assert.deepEqual(response, {
    products: [{
      id: 'loaf', title: 'Sourdough', description: { plain: 'Fresh loaf.' }, url: loaf.url,
      media: [{ type: 'image', url: loaf.image, alt_text: 'Sourdough' }],
      price_range: { min: { amount: 500, currency: 'USD' }, max: { amount: 550, currency: 'USD' } },
      categories: [{ value: 'Bread' }],
      options: [{ name: 'Slicing', values: [{ label: 'Whole' }, { label: 'Sliced' }] }],
      variants: [{
        id: plain.id, title: 'Plain', price: { amount: 500, currency: 'USD' },
        description: { plain: 'Fresh loaf.' }, availability: { available: true },
        options: [{ name: 'Slicing', label: 'Whole' }],
      }],
    }],
    pagination: { has_next_page: false, total_count: 1 },
  });
});

test('UCP filter-only browsing combines category OR with price AND before stable pagination', async () => {
  const filters = { categories: ['Pies', 'Bread'], price: { min: 300, max: 550 } };
  const search = (cursor?: string) => runCatalog(request => {
    assert.deepEqual(request, {});
    return [{ id: 'pie', title: 'Pie', categories: ['Pies'], variants: [{ ...plain, id: 'pie:1', amount: 650 }] }, ...catalog()];
  }, 'search_catalog', { filters, pagination: cursor ? { limit: 1, cursor } : { limit: 1 } });
  const { products, pagination } = await search();
  assert.equal((products as UcpCatalogProduct[])[0].id, 'loaf');
  const { cursor } = pagination as { cursor: string };
  assert.equal(typeof cursor, 'string');
  assert.deepEqual(pagination, { has_next_page: true, total_count: 2, cursor });
  const next = await search(cursor);
  assert.equal((next.products as UcpCatalogProduct[])[0].id, 'bun');
  assert.deepEqual(next.pagination, { has_next_page: false, total_count: 2 });
  const { products: none } = await runCatalog(catalog, 'search_catalog', { filters: { categories: ['Fruit'] } });
  assert.deepEqual(none, []);
  await assert.rejects(runCatalog(catalog, 'search_catalog', { filters, context: { currency: 'EUR' } }),
    { code: 'invalid_request', status: 400 });
});

test('UCP search defaults to 10 products and caps a larger page request at 50', async () => {
  const many = () => Array.from({ length: 54 }, (_, i) => ({
    id: 'bread:' + i, title: 'Bread', variants: [{ ...plain, id: 'variant:' + i }],
  }));
  const result = await runCatalog(many, 'search_catalog', { query: 'bread' });
  assert.equal((result.products as unknown[]).length, 10);
  const large = await runCatalog(many, 'search_catalog', { query: 'bread', pagination: { limit: 200 } });
  assert.equal((large.products as unknown[]).length, 50);
});

test('UCP batch lookup deduplicates both IDs and products, correlates exact and featured variants', async () => {
  const lookup = (ids: string[]) => runCatalog(catalog, 'lookup_catalog', { ids });
  const result = await lookup(['loaf:plain', 'loaf', 'loaf:cut', 'loaf', 'missing']);
  const products = result.products as { variants: { inputs: unknown[] }[] }[];
  assert.equal(products.length, 1);
  assert.deepEqual(products[0].variants.map(v => v.inputs), [
    [{ id: 'loaf', match: 'featured' }, { id: 'loaf:plain', match: 'exact' }],
    [{ id: 'loaf:cut', match: 'exact' }],
  ]);
  assert.deepEqual(await lookup(['missing']), { products: [] });
  const { products: filtered } = await runCatalog(catalog, 'lookup_catalog', {
    ids: ['loaf', 'loaf:plain'], filters: { price: { min: 501 } },
  });
  const [{ variants }] = filtered as { variants: { id: string; inputs: unknown[] }[] }[];
  assert.deepEqual(variants.map(v => [v.id, v.inputs]), [['loaf:cut', [{ id: 'loaf', match: 'featured' }]]]);
});

test('UCP detail prefers an exact variant over conflicting selections, retains stock state and signals', async () => {
  const { product } = await runCatalog(catalog, 'get_product', {
    id: 'loaf:cut', selected: [{ name: 'Slicing', label: 'Whole' }],
  });
  const detail = product as Detail;
  assert.deepEqual(detail.selected, [{ name: 'Slicing', label: 'Sliced' }]);
  assert.deepEqual(detail.options, [{ name: 'Slicing', values: [
    { label: 'Whole', available: true, exists: true },
    { label: 'Sliced', available: false, exists: true },
  ] }]);
  assert.deepEqual(detail.variants.map(v => [v.id, v.availability.available]), [['loaf:cut', false]]);
  const regular = await runCatalog(catalog, 'get_product', { id: 'loaf' });
  assert.deepEqual((regular.product as Detail).selected, [{ name: 'Slicing', label: 'Whole' }]);
  await assert.rejects(runCatalog(catalog, 'get_product', { id: 'absent' }),
    (e: unknown) => e instanceof UcpCatalogError && e.status === 200 && e.code === 'not_found');
  await assert.rejects(runCatalog(catalog, 'get_product', { id: 'loaf:cut', filters: { price: { max: 500 } } }),
    { code: 'not_found' });
});

test('UCP selection relaxation honors preference order and distinguishes nonexistent combinations', async () => {
  const variant = (id: string, size: string, color: string) => ({
    ...plain, id, options: [{ name: 'Size', label: size }, { name: 'Color', label: color }],
  });
  const shirt = { id: 'shirt', title: 'Shirt', variants: [variant('S', 'Small', 'Red'), variant('L', 'Large', 'Blue')] };
  const selected = Object.freeze([{ name: 'Size', label: 'Small' }, { name: 'Color', label: 'Blue' }]);
  const result = await runCatalog(() => [shirt], 'get_product', { id: 'shirt', selected, preferences: ['Color', 'Size'] });
  const detail = result.product as Detail;
  assert.deepEqual(detail.selected, [{ name: 'Color', label: 'Blue' }]);
  assert.deepEqual(detail.options[0], { name: 'Size', values: [
    { label: 'Small', available: false, exists: false },
    { label: 'Large', available: true, exists: true },
  ] });
  assert.deepEqual(detail.variants.map(v => v.id), ['L']);
});

test('UCP malformed inputs, oversized batches and pre-cancelled requests never invoke the host', async () => {
  let calls = 0;
  const host = () => { calls++; return []; };
  for (const input of [
    null, {}, { query: '  ' }, { query: 7 }, { query: 'x'.repeat(257) }, { filters: {} }, { filters: { price: {} } },
    { filters: { price: { min: 5, max: 4 } } }, { filters: { categories: [] } }, { filters: { price: { min: 4.5 } } },
    { query: 'x', pagination: { limit: 0 } }, { query: 'x', pagination: { cursor: '../10' } },
    { query: 'x', context: { currency: 'USD0' } }, { query: 'x', endpoint: 'https://example.org' },
  ]) {
    await assert.rejects(runCatalog(host, 'search_catalog', input), { status: 400, code: 'invalid_request' });
  }
  await assert.rejects(runCatalog(host, 'lookup_catalog', { ids: [] }), { code: 'invalid_request' });
  await assert.rejects(runCatalog(host, 'lookup_catalog', { ids: Array(51).fill('a') }),
    { status: 400, code: 'request_too_large' });
  const option = { name: 'Size', label: 'Large' };
  await assert.rejects(runCatalog(host, 'get_product', { id: 'loaf', selected: [option, option] }),
    { code: 'invalid_request' });
  await assert.rejects(runCatalog(host, 'get_product', { id: 'loaf' }, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('UCP rejects invalid price, ID, inventory, links or option data from hosts as server faults', async () => {
  for (const product of [
    { ...loaf, title: '' }, { ...loaf, image: 'javascript:alert(1)' }, { ...loaf, url: 'https://user:pass@shop.example' },
    { ...loaf, image: 'https:shop.example/image' }, { ...loaf, url: 'https://@shop.example/loaf' },
    { ...loaf, url: 'https://shop.example/\nloaf' },
    { ...loaf, variants: [] }, { ...loaf, variants: [plain, plain] },
    { ...loaf, variants: [plain, { ...plain, id: 'other', currency: 'GBP' }] },
    ...[
      { id: 'loaf' }, { amount: -1 }, { amount: 4.5 }, { amount: Number.MAX_SAFE_INTEGER + 1 },
      { currency: 'usd' }, { available: 'yes' }, { options: [{ name: 'Size', label: ' ' }] },
    ].map(overrides => ({ ...loaf, variants: [{ ...plain, ...overrides }] })),
  ]) {
    await assert.rejects(runCatalog(() => [product as UcpCatalogProduct], 'search_catalog', { query: 'bread' }), TypeError);
  }
});

test('UCP catalog errors leave unrecognized request keys out of public diagnostics', async () => {
  await assert.rejects(runCatalog(catalog, 'search_catalog', {
    query: 'bread', filters: { categories: ['Bread'], 'private client field': true },
  }), { status: 400, code: 'invalid_request', message: 'Unexpected catalog field.' });
});

test('UCP limits distinct option axes across the whole product, independent of variant count', async () => {
  const variants = Array.from({ length: 17 }, (_, i) => ({
    ...plain, id: 'option:' + i, options: [{ name: 'Axis ' + i, label: 'First' }],
  }));
  const host = () => [{ ...loaf, variants }];
  await assert.rejects(runCatalog(host, 'get_product', { id: 'loaf' }), TypeError);
  variants[16].options = [{ name: 'Axis 0', label: 'Second' }];
  const { product } = await runCatalog(host, 'get_product', { id: 'loaf' });
  assert.equal((product as Detail).options.length, 16);
});

test('UCP budgets projected UTF-8 bytes, resumes search without gaps and never truncates lookup or detail', async () => {
  const description = '食'.repeat(16_384);
  const rows = Array.from({ length: 44 }, (_, i) => ({
    id: 'bread:' + i, title: 'Bread', description, variants: [{ ...plain, id: 'variant:' + i }],
  }));
  const browse = (cursor?: string) => runCatalog(() => rows, 'search_catalog', {
    query: 'bread', pagination: { limit: 50, ...(cursor && { cursor }) },
  });
  const first = await browse();
  const firstPage = first.products as UcpCatalogProduct[];
  assert.ok(firstPage.length > 0 && firstPage.length < rows.length);
  assert.ok(new TextEncoder().encode(JSON.stringify(firstPage)).length <= 4 * 1024 * 1024);
  const cursor = 'p' + firstPage.length;
  assert.deepEqual(first.pagination, { cursor, has_next_page: true, total_count: rows.length });
  const next = await browse(cursor);
  const ids = rows.map(p => p.id);
  assert.deepEqual([...firstPage, ...next.products as UcpCatalogProduct[]].map(p => p.id), ids);
  assert.deepEqual(next.pagination, { has_next_page: false, total_count: rows.length });
  await assert.rejects(runCatalog(() => rows, 'lookup_catalog', { ids }), { code: 'request_too_large' });
  const variants = Array.from({ length: 90 }, (_, i) => ({ ...plain, id: 'size:' + i }));
  await assert.rejects(runCatalog(() => [{ ...loaf, description, variants }], 'get_product', { id: 'loaf' }), TypeError);
});
