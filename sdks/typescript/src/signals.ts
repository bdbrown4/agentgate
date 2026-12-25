/** A preference for public content. Hosts choose every directive explicitly. */
export type ContentSignals = Partial<Record<'search' | 'ai-input' | 'ai-train', 'yes' | 'no'>>;

export function contentSignal(signals: ContentSignals): string {
  const directives: string[] = [];
  for (const key of ['search', 'ai-input', 'ai-train'] as const) {
    const value = signals[key];
    if (value === undefined) continue;
    if (value !== 'yes' && value !== 'no') throw new TypeError('Expected yes or no for ' + key);
    directives.push(key + '=' + value);
  }
  return directives.join(', ');
}

/** Return a copy. An existing host policy takes precedence, including an empty value. */
export function contentSignalHeaders(signals: ContentSignals, existing?: HeadersInit): Headers {
  const headers = new Headers(existing);
  if (!headers.has('Content-Signal')) {
    const value = contentSignal(signals);
    if (value) headers.set('Content-Signal', value);
  }
  return headers;
}
