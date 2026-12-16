// Local-only diagnostics. Keep this entry point usable in browsers and edge workers.
export { pickFields, selectResponse, type ResponseMode } from './response-format.ts';

export interface EfficiencyOptions {
  /** Optional inclusive budget for the whole compact JSON payload, in UTF-8 bytes. */
  maxBytes?: number;
}

export interface EfficiencyReport {
  bytes: number;
  /** Planning estimate only, using four UTF-8 bytes per token. */
  estimatedTokens: number;
  /** Extra occurrences of equal JSON objects, excluding children of a counted repeat. */
  repeatedObjects: number;
  /** Extra occurrences of image URLs, including those inside repeated objects. */
  repeatedImageUrls: number;
  /** A JSON text block also represents the structured result. */
  textMirror: boolean;
  maxBytes?: number;
  overBudget: boolean;
  recommendations: string[];
}

type Fields = { [key: string]: Json };
type Json = null | boolean | number | string | Json[] | Fields;
const isObject = (value: Json | undefined): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_VALUES = 100_000;
const MAX_DEPTH = 64;

// Walk only plain JSON data properties. Calling JSON.stringify on arbitrary
// input directly could run getters/toJSON or expand a shared graph unboundedly.
function snapshot(input: unknown): { data: Json; bytes: number } {
  const invalid = new TypeError('Expected plain JSON data with finite numbers and no cycles or accessors.');
  const limit = new RangeError('Tool result exceeds 4 MiB, 100,000 values or 64 levels of nesting.');
  const ancestors = new Set<object>();
  const encoder = new TextEncoder();
  let bytes = 0;
  let remaining = MAX_VALUES;
  function measure(value: string | boolean | number | null) {
    if (typeof value === 'string' && value.length > MAX_BYTES - bytes) throw limit;
    bytes += encoder.encode(JSON.stringify(value)).length;
    if (bytes > MAX_BYTES) throw limit;
  }
  function visit(value: unknown, depth: number): Json {
    if (depth > MAX_DEPTH || --remaining < 0) throw limit;
    if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))) {
      measure(value);
      return value;
    }
    if (typeof value !== 'object' || ancestors.has(value)) throw invalid;
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw invalid;
    if (array && value.length > remaining) throw limit;
    const keys = Object.keys(value);
    if (keys.length > remaining) throw limit;
    if (array && keys.length !== value.length) throw invalid;
    bytes += 2 + Math.max(0, keys.length - 1); // brackets/braces and commas
    if (bytes > MAX_BYTES) throw limit;
    ancestors.add(value);
    const copy: Fields | Json[] = array ? [] : Object.create(null);
    for (const [index, key] of keys.entries()) {
      if (array && key !== String(index)) throw invalid;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw invalid;
      if (!array) {
        bytes++; // colon
        measure(key);
      }
      const item = visit(descriptor.value, depth + 1);
      if (Array.isArray(copy)) copy.push(item);
      else copy[key] = item;
    }
    ancestors.delete(value);
    return copy;
  }
  try {
    return { data: visit(input, 0), bytes };
  } catch (error) {
    throw error === limit ? limit : invalid;
  }
}

// Compare parsed text to a bounded snapshot. Key order is immaterial, array
// order is significant. Stop scanning after eight candidate JSON text blocks.
function hasTextMirror(content: Json, structured: Fields): boolean {
  if (!Array.isArray(content)) return false;
  function same(a: Json, b: Json): boolean {
    if (a === b) return true;
    if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
    if (!isObject(a) || !isObject(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && same(a[k], b[k]));
  }
  let attempts = 0;
  for (const part of content) {
    if (!isObject(part) || part.type !== 'text' || typeof part.text !== 'string' || !/^\s*\{/.test(part.text)) continue;
    if (++attempts > 8) break;
    try {
      if (same(structured, JSON.parse(part.text))) return true;
    } catch { /* Ordinary prose can start with an opening brace. */ }
  }
  return false;
}

const imageField = /^(?:img|image|photo|thumbnail)s?(?:[_-]?(?:url|src)s?)?$/i;
function isImageUrl(value: string, hint: boolean): boolean {
  return /^(?:https?:\/\/|\/)/i.test(value) &&
    (hint || /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(value.split(/[?#]/, 1)[0]));
}

// Assign each distinct value a small integer. Parents use child IDs so an
// entire subtree never has to be serialized again for every ancestor.
function repeats(data: Json) {
  const ids = new Map<string, number>();
  const images = new Set<string>();
  let repeatedImageUrls = 0;
  function visit(value: Json, image = false): { id: number; count: number } {
    let count = 0;
    function child(item: Json, hint: boolean) {
      const nested = visit(item, hint);
      count += nested.count;
      return nested.id;
    }
    let key: string;
    if (Array.isArray(value)) {
      key = '[' + value.map(item => child(item, image)).join(',') + ']';
    } else if (isObject(value)) {
      key = '{' + Object.keys(value).sort().map(k => {
        const hint = imageField.test(k) || (image && /^(?:src|url|href)$/i.test(k));
        return JSON.stringify(k) + ':' + child(value[k], hint);
      }).join(',') + '}';
    } else {
      if (typeof value === 'string' && isImageUrl(value, image)) {
        if (images.has(value)) repeatedImageUrls++;
        else images.add(value);
      }
      key = JSON.stringify(value);
    }
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    } else if (isObject(value)) {
      count = 1; // This repeated object already includes any repeated children.
    }
    return { id, count };
  }
  const repeatedObjects = visit(data).count;
  return { repeatedObjects, repeatedImageUrls };
}

/**
 * Analyze a JSON fixture, MCP tool result or JSON-RPC response in memory.
 * Byte cost includes the whole envelope. Repetition counts inspect only
 * structuredContent when present, so a compatibility text copy counts once.
 * Reports contain counts and fixed advice, never sample values or field names.
 */
export function analyzeToolResult(value: unknown, options: EfficiencyOptions = {}): EfficiencyReport {
  const { maxBytes } = options;
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError('maxBytes must be a non-negative safe integer.');
  }
  const { data, bytes } = snapshot(value);
  const result = isObject(data) && data.jsonrpc === '2.0' && Object.hasOwn(data, 'result') ? data.result : data;
  const structured = isObject(result) && isObject(result.structuredContent) ? result.structuredContent : undefined;
  const textMirror = !!structured && isObject(result) && hasTextMirror(result.content, structured);
  const { repeatedObjects, repeatedImageUrls } = repeats(structured ?? result);
  const overBudget = maxBytes !== undefined && bytes > maxBytes;
  const recommendations: string[] = [];
  if (overBudget) recommendations.push('Consider pagination or an opt-in compact response to meet the byte budget.');
  if (repeatedObjects) recommendations.push('Return each repeated record once and use stable references where clients support them.');
  if (repeatedImageUrls) recommendations.push('Consider moving repeated image URLs to a detail view.');
  if (textMirror) recommendations.push('The JSON text mirrors structured content. Keep compatibility copies in sync when simplifying the data.');
  return {
    bytes, estimatedTokens: Math.ceil(bytes / 4), repeatedObjects, repeatedImageUrls, textMirror,
    ...(maxBytes !== undefined && { maxBytes }), overBudget, recommendations,
  };
}
