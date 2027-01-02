export type JsonObject = Record<string, unknown>;

/** Narrow the outer shape only. Each protocol still validates its own fields. */
export function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function objectValue(value: unknown): JsonObject | undefined {
  return isRecord(value) ? value : undefined;
}
