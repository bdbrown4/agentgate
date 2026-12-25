/** Compare JSON data across serializers. Arrays stay ordered and object keys
 * are literal. On a match, the adapter still compares the original bytes in
 * its atomic write. Keep this dependency-free for browser memory stores. */
export function sameStateJson(a: string | undefined | null, b: string | undefined | null): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  const stack: [unknown, unknown][] = [[JSON.parse(a), JSON.parse(b)]];
  while (stack.length) {
    const [x, y] = stack.pop()!;
    if (x === y) continue;
    if (!x || !y || typeof x !== 'object' || typeof y !== 'object' || Array.isArray(x) !== Array.isArray(y)) return false;
    const keys = Object.keys(x);
    if (keys.length !== Object.keys(y).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(y, key)) return false;
      stack.push([(x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key]]);
    }
  }
  return true;
}
