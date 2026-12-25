// JSON.parse validates syntax but overwrites duplicate keys. Signed bytes and
// parsed arguments must have a single interpretation, including escaped keys.
function checkMembers(text: string) {
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      if (stack.length >= 48) throw new SyntaxError('Invalid JSON members.');
      stack.push(ch === '{' ? new Set() : null);
    } else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === ':') {
        const key: string = JSON.parse(text.slice(start, i + 1));
        const keys = stack.at(-1);
        if (!keys || keys.has(key)) throw new SyntaxError('Invalid JSON members.');
        keys.add(key);
      }
    }
  }
}

/** Decode a bounded UTF-8 document without silently accepting duplicate keys. */
export function parseJsonObject(data: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  const body: unknown = JSON.parse(text);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SyntaxError('Expected a JSON object.');
  checkMembers(text);
  // At this point the nesting depth is bounded.
  JSON.stringify(body, (key, value) => {
    // Unicode mode treats a paired surrogate as one scalar outside this range.
    if (/[\uD800-\uDFFF]/u.test(key) || (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value))) {
      throw new SyntaxError('Invalid Unicode scalar.');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) throw new SyntaxError('Invalid JSON number.');
    return value;
  });
  return body as Record<string, unknown>;
}
