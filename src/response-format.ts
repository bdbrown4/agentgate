/** Full results remain the default. A tool explicitly opts in to the compact shape. */
export type ResponseMode = 'full' | 'compact';

/** Pick fields from an already-public JSON record. Nested values are shared. */
export function pickFields<T extends object, K extends Extract<keyof T, string>>(
  value: T,
  fields: readonly K[],
): Pick<T, K> {
  const pairs: [K, T[K]][] = [];
  for (const key of fields) {
    if (Object.prototype.propertyIsEnumerable.call(value, key)) pairs.push([key, value[key]]);
  }
  return Object.fromEntries(pairs) as Pick<T, K>;
}

/**
 * Format an existing result once. The caller declares the compact shape and
 * controls which fields it contains. No implicit truncation or tool retries.
 */
export function selectResponse<T, C>(value: T, mode: 'compact', compact: (value: T) => C): C;
export function selectResponse<T, C>(value: T, mode: 'full' | undefined, compact: (value: T) => C): T;
export function selectResponse<T, C>(value: T, mode: ResponseMode | undefined, compact: (value: T) => C): T | C;
export function selectResponse<T, C>(value: T, mode: ResponseMode | undefined, compact: (value: T) => C): T | C {
  if (mode === undefined || mode === 'full') return value;
  if (mode === 'compact') return compact(value);
  throw new TypeError('Expected a full or compact response mode');
}
