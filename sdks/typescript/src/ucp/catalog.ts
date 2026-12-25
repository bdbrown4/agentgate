import { type JsonSchema, validateJsonSchema } from '../validate.ts';
import { https } from './authority.ts';

interface Option { name: string; label: string }

/** Describe a purchasable option with the merchant's current price and availability. */
export interface UcpCatalogVariant {
  /** Stable, unique across both products and variants. */
  id: string;
  title: string;
  /** Non-negative integer in ISO 4217 minor units. */
  amount: number;
  currency: string;
  available: boolean;
  options?: readonly Option[];
}

/** Public fields only. The first eligible variant is featured by default. */
export interface UcpCatalogProduct {
  id: string;
  title: string;
  description?: string;
  url?: string;
  image?: string;
  categories?: readonly string[];
  variants: readonly UcpCatalogVariant[];
}

/**
 * Small-catalog adapter. Return all ranked matches for a query or a complete
 * public snapshot when omitted. The SDK filters, resolves IDs and paginates.
 * Buyer context, signals and attribution are never passed to this handler.
 */
export type UcpCatalog = (
  request: { query?: string }, signal?: AbortSignal,
) => readonly UcpCatalogProduct[] | Promise<readonly UcpCatalogProduct[]>;

export class UcpCatalogError extends Error {
  readonly code: 'invalid_request' | 'request_too_large' | 'not_found';
  readonly status: 200 | 400;

  constructor(code: UcpCatalogError['code'], message: string) {
    super(message);
    this.name = 'UcpCatalogError';
    this.code = code;
    // A missing product is an application outcome in the UCP response envelope.
    this.status = code === 'not_found' ? 200 : 400;
  }
}

const maxBatch = 50;
const maxAxes = 16;
const maxProductBytes = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const text = { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' };
const amount = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const common = {
  filters: {
    type: 'object', additionalProperties: false,
    anyOf: [{ required: ['categories'] }, { required: ['price'] }],
    properties: {
      categories: { type: 'array', items: text, minItems: 1, maxItems: 50 },
      price: {
        type: 'object', additionalProperties: false, properties: { min: amount, max: amount },
        anyOf: [{ required: ['min'] }, { required: ['max'] }],
      },
    },
  },
  context: { type: 'object', properties: { currency: { type: 'string', pattern: '^[A-Z]{3}$' } } },
  signals: { type: 'object' },
  attribution: { type: 'object' },
};

/** Inner request schemas shared by UCP's REST and MCP bindings. */
export const catalogSchemas = {
  search_catalog: {
    type: 'object', additionalProperties: false,
    anyOf: [{ required: ['query'] }, { required: ['filters'] }],
    properties: {
      ...common, query: text,
      pagination: {
        type: 'object', additionalProperties: false,
        properties: {
          cursor: { type: 'string', maxLength: 16, pattern: '^p[1-9][0-9]{0,9}$' },
          limit: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        },
      },
    },
  },
  lookup_catalog: {
    type: 'object', additionalProperties: false, required: ['ids'],
    properties: { ...common, ids: { type: 'array', minItems: 1, maxItems: maxBatch, items: text } },
  },
  get_product: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      ...common, id: text,
      selected: {
        type: 'array', maxItems: maxAxes,
        items: {
          type: 'object', required: ['name', 'label'], additionalProperties: false,
          properties: { name: text, label: text, id: text },
        },
      },
      preferences: { type: 'array', items: text, uniqueItems: true, maxItems: maxAxes },
    },
  },
} satisfies Record<string, JsonSchema>;

type Operation = keyof typeof catalogSchemas;

interface RequestFields {
  query?: string;
  pagination?: { limit?: number; cursor?: string };
  ids?: string[];
  id?: string;
  selected?: Option[];
  preferences?: string[];
  filters?: { categories?: string[]; price?: { min?: number; max?: number } };
  context?: { currency?: string };
}

function parse(operation: Operation, input: unknown): RequestFields {
  const fields = input as RequestFields;
  if (operation === 'lookup_catalog' && Array.isArray(fields?.ids) && fields.ids.length > maxBatch) {
    throw new UcpCatalogError('request_too_large', 'Provide at most ' + maxBatch + ' identifiers.');
  }
  const issue = validateJsonSchema(catalogSchemas[operation], input);
  // Unknown property names come directly from the request. Keep them out
  // of public errors, including arbitrary text nested in a filter.
  if (issue) throw new UcpCatalogError('invalid_request',
    issue.endsWith(': not allowed') ? 'Unexpected catalog field.' : issue);
  const price = fields.filters?.price;
  if (price?.min !== undefined && price.max !== undefined && price.min > price.max) {
    throw new UcpCatalogError('invalid_request', 'Minimum price exceeds maximum price.');
  }
  if (fields.selected && new Set(fields.selected.map(o => o.name)).size !== fields.selected.length) {
    throw new UcpCatalogError('invalid_request', 'Select each option name at most once.');
  }
  return fields;
}

// A malformed host snapshot is a server error, never a caller validation error.
function check(valid: boolean): void {
  if (!valid) throw new TypeError('Invalid public UCP catalog data.');
}

function label(value: string, max = 256) {
  check(typeof value === 'string' && !!value.trim() && value.length <= max);
}

function validateSnapshot(products: readonly UcpCatalogProduct[]) {
  check(Array.isArray(products));
  const seen = new Set<string>();
  function identify(id: string) {
    label(id);
    check(id === id.trim() && !seen.has(id));
    seen.add(id);
  }
  for (const p of products) {
    identify(p.id);
    label(p.title, 1024);
    if (p.description !== undefined) label(p.description, 16_384);
    for (const link of [p.url, p.image]) {
      if (link === undefined) continue;
      label(link, 8192);
      check(https(link));
    }
    if (p.categories !== undefined) {
      check(Array.isArray(p.categories) && p.categories.length <= 50);
      for (const category of p.categories) label(category);
    }
    check(Array.isArray(p.variants) && p.variants.length > 0 && p.variants.length <= 250);
    const axes = new Set<string>();
    for (const v of p.variants) {
      identify(v.id);
      label(v.title, 1024);
      check(Number.isSafeInteger(v.amount) && v.amount >= 0 && typeof v.available === 'boolean');
      check(typeof v.currency === 'string' && /^[A-Z]{3}$/.test(v.currency) && v.currency === p.variants[0].currency);
      if (v.options !== undefined) {
        check(Array.isArray(v.options) && v.options.length <= maxAxes);
        const names = new Set<string>();
        for (const option of v.options) {
          label(option.name);
          label(option.label);
          check(!names.has(option.name));
          names.add(option.name);
          axes.add(option.name);
          check(axes.size <= maxAxes);
        }
      }
    }
  }
}

function matches(variant: UcpCatalogVariant, selected: readonly Option[]) {
  return selected.every(s => variant.options?.some(o => o.name === s.name && o.label === s.label));
}

function optionsFor(product: UcpCatalogProduct, selected?: readonly Option[]) {
  const axes = new Map<string, Set<string>>();
  for (const variant of product.variants) {
    for (const { name, label } of variant.options ?? []) {
      if (!axes.has(name)) axes.set(name, new Set());
      axes.get(name)!.add(label);
    }
  }
  return Array.from(axes, ([name, labels]) => {
    // Compare each alternative with the other effective axes held fixed.
    const stock = new Map<string, boolean>();
    if (selected) {
      const others = selected.filter(s => s.name !== name);
      for (const variant of product.variants) {
        const option = variant.options?.find(o => o.name === name);
        if (option && matches(variant, others)) {
          stock.set(option.label, variant.available || !!stock.get(option.label));
        }
      }
    }
    const values = Array.from(labels, label => selected
      ? { label, exists: stock.has(label), available: stock.get(label) ?? false }
      : { label });
    return { name, values };
  });
}

const publicOption = ({ name, label }: Option) => ({ name, label });

function productData(
  p: UcpCatalogProduct, variants: readonly UcpCatalogVariant[], selected?: readonly Option[], ids?: Set<string>,
) {
  // Project fields individually. Host records can include internal inventory
  // counts, procurement costs or other data that must not reach the platform.
  const amounts = p.variants.map(v => v.amount);
  const currency = p.variants[0].currency;
  const options = optionsFor(p, selected);
  return {
    id: p.id, title: p.title, description: { plain: p.description ?? p.title },
    ...(p.url && { url: p.url }),
    ...(p.image && { media: [{ type: 'image', url: p.image, alt_text: p.title }] }),
    ...(p.categories?.length && { categories: p.categories.map(value => ({ value })) }),
    price_range: {
      min: { amount: Math.min(...amounts), currency },
      max: { amount: Math.max(...amounts), currency },
    },
    ...(options.length && { options }),
    ...(selected && { selected: selected.map(publicOption) }),
    variants: variants.map((v, index) => ({
      id: v.id, title: v.title, description: { plain: p.description ?? v.title },
      price: { amount: v.amount, currency }, availability: { available: v.available },
      ...(v.options?.length && { options: v.options.map(publicOption) }),
      ...(ids && { inputs: [
        ...(index === 0 && ids.has(p.id) ? [{ id: p.id, match: 'featured' }] : []),
        ...(ids.has(v.id) ? [{ id: v.id, match: 'exact' }] : []),
      ] }),
    })),
  };
}

// Measure only the projected public fields. Charge every copy of a shared
// description without serializing a potentially huge variant list at once.
function projectedBytes(product: ReturnType<typeof productData>) {
  const size = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  let bytes = size({ ...product, variants: [] });
  check(bytes <= maxProductBytes);
  for (const [i, variant] of product.variants.entries()) {
    bytes += size(variant) + (i ? 1 : 0);
    check(bytes <= maxProductBytes);
  }
  return bytes;
}

function detail(p: UcpCatalogProduct, variants: UcpCatalogVariant[], input: RequestFields) {
  const exact = variants.find(v => v.id === input.id);
  const selected = [...(exact?.options ?? input.selected ?? variants[0].options ?? [])];
  if (exact) {
    // A variant ID always wins over conflicting selections.
    const remaining = variants.filter(v => v !== exact && matches(v, exact.options ?? []));
    return productData(p, [exact, ...remaining], exact.options ?? []);
  }
  const order = new Set([...(input.preferences ?? []), ...selected.map(o => o.name)]);
  let matching = variants.filter(v => matches(v, selected));
  for (const name of Array.from(order).reverse()) {
    if (matching.length) break;
    const index = selected.findIndex(o => o.name === name);
    if (index < 0) continue;
    selected.splice(index, 1);
    matching = variants.filter(v => matches(v, selected));
  }
  return productData(p, matching, selected);
}

/** Return the catalog body. The transport adds the negotiated UCP envelope. */
export async function runCatalog(
  catalog: UcpCatalog, operation: Operation, input: unknown, signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const fields = parse(operation, input);
  signal?.throwIfAborted();
  const products = await catalog(fields.query ? { query: fields.query.trim() } : {}, signal);
  signal?.throwIfAborted();
  validateSnapshot(products);
  const { categories, price } = fields.filters ?? {};
  const ids = fields.ids && new Set(fields.ids);
  const offset = Number(fields.pagination?.cursor?.slice(1) ?? 0);
  const limit = Math.min(fields.pagination?.limit ?? 10, 50);
  const results: ReturnType<typeof productData>[] = [];
  let remaining = maxProductBytes;
  function append(product: ReturnType<typeof productData>) {
    remaining -= projectedBytes(product) + (results.length ? 1 : 0);
    if (remaining >= 0) results.push(product);
    else if (ids) throw new UcpCatalogError('request_too_large', 'Request fewer catalog identifiers.');
    // Search stops at the first product that does not fit. Keep counting
    // filtered matches so the next cursor resumes at that exact product.
  }
  let count = 0;
  const currency = price && fields.context?.currency;
  if (currency && products.length && !products.some(p => p.variants[0].currency === currency)) {
    throw new UcpCatalogError('invalid_request', 'Price filters require the catalog currency.');
  }
  for (const p of products) {
    if (currency && p.variants[0].currency !== currency) continue;
    if (categories && !categories.some(c => p.categories?.includes(c))) continue;
    const variants = p.variants.filter(v => v.amount >= (price?.min ?? 0) && v.amount <= (price?.max ?? Infinity));
    if (!variants.length) continue;
    if (operation === 'get_product') {
      if (fields.id === p.id || variants.some(v => v.id === fields.id)) {
        const product = detail(p, variants, fields);
        projectedBytes(product);
        return { product };
      }
    } else if (ids) {
      const correlated = variants.filter((v, i) => ids.has(v.id) || (i === 0 && ids.has(p.id)));
      if (correlated.length) append(productData(p, correlated, undefined, ids));
    } else {
      if (count >= offset && remaining > 0 && results.length < limit) append(productData(p, [variants[0]]));
      count++;
    }
  }
  if (operation === 'get_product') throw new UcpCatalogError('not_found', 'Product not found.');
  if (ids) return { products: results };
  const end = offset + results.length;
  return {
    products: results,
    pagination: { has_next_page: end < count, total_count: count, ...(end < count && { cursor: 'p' + end }) },
  };
}
