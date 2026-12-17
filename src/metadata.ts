/** Bound untrusted catalog copy at import. Renderers must still escape for their output format. */
export function cleanMetadata(text: string, limit = 2048): string {
  return text.slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, '') // Do not split a surrogate pair at the limit.
    .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ')
    .trim();
}
