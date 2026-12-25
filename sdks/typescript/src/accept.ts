// Accept parameters may contain commas, semicolons and escaped quotes.
function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (quoted && value[i] === '\\') i++;
    else if (value[i] === '"') quoted = !quoted;
    else if (!quoted && value[i] === delimiter) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/** Exact ranges take precedence over wildcards, even at q=0. */
export function mediaPreferences(
  accept: string | null | undefined,
  alternative: string,
  fallback: string,
) {
  const alternativeRange = alternative.split('/')[0] + '/*';
  const fallbackRange = fallback.split('/')[0] + '/*';
  const quality = new Map<string, number>();
  for (const part of splitOutsideQuotes(accept?.toLowerCase() ?? '', ',')) {
    const [media, ...params] = splitOutsideQuotes(part, ';').map((value) => value.trim());
    if (![alternative, fallback, alternativeRange, fallbackRange, '*/*'].includes(media)) continue;
    const q = params.find((param) => /^q\s*=/.test(param))?.split('=').slice(1).join('=').trim();
    // Accept the common shorthand ".8", but never parse a malformed prefix as 1.
    const value = q === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|\.\d{1,3}|1(?:\.0{0,3})?)$/.test(q) ? Number(q) : 0;
    quality.set(media, value);
  }
  const wildcard = quality.get('*/*') ?? 0;
  const preference = (type: string, range: string) => ({
    quality: quality.get(type) ?? quality.get(range) ?? wildcard,
    explicit: quality.has(type),
  });
  return [preference(alternative, alternativeRange), preference(fallback, fallbackRange)] as const;
}

export function prefersMediaType(
  accept: string | null | undefined,
  alternative: string,
  fallback: string,
  explicitWinsTie = false,
): boolean {
  if (!accept) return false;
  const [a, b] = mediaPreferences(accept, alternative, fallback);
  return a.quality > b.quality || (explicitWinsTie && a.quality > 0 && a.quality === b.quality && a.explicit && !b.explicit);
}
