// Edge and browser entry point. Keep this module free of Node imports.
import { prefersMediaType } from './accept.ts';

/** Merge Vary tokens, case-insensitively, preserving first-seen order. */
export function mergeVary(existing: string | null | undefined, tokens: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of [...(existing ?? '').split(','), ...tokens]) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (key === '*') return '*';
  }
  return out.join(', ');
}

/** A more specific range overrides a wildcard, even at q=0. HTML wins ties. */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  return prefersMediaType(accept, 'text/markdown', 'text/html');
}

/** Planning estimate for the final Markdown representation, in UTF-8 bytes / 4. */
export function estimateMarkdownTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).byteLength / 4);
}

export interface MarkdownOptions {
  /** Base headers, copied before merging Vary and setting the representation metadata. */
  headers?: HeadersInit;
  /** Omit the estimate by default. Supply your tokenizer to count exactly. */
  tokens?: boolean | ((text: string) => number);
}

/** Build headers from the exact text that will be sent, including trailing links. */
export function markdownHeaders(text: string, options: MarkdownOptions = {}): Headers {
  const headers = new Headers(options.headers);
  headers.set('Content-Type', 'text/markdown; charset=utf-8');
  headers.set('Vary', mergeVary(headers.get('Vary'), ['Accept']));
  if (options.tokens) {
    const estimate = options.tokens === true ? estimateMarkdownTokens : options.tokens;
    const value = estimate(text);
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Markdown token estimate must be a non-negative safe integer.');
    headers.set('X-Markdown-Tokens', String(value));
  }
  return headers;
}

export interface MarkdownPageOptions extends MarkdownOptions {
  /** Return null to decline this page and let the host continue. */
  render?: (request: Request) => string | null | Promise<string | null>;
}

/**
 * Call only for public pages with a Markdown representation. The host owns
 * the HTML response and must vary it on Accept too (agentDiscoveryHeaders).
 */
export async function markdownPage(request: Request, options: MarkdownPageOptions = {}): Promise<Response | undefined> {
  if (!options.render || (request.method !== 'GET' && request.method !== 'HEAD') ||
      !prefersMarkdown(request.headers.get('Accept'))) return;
  const text = await options.render(request);
  if (text === null) return;
  return new Response(request.method === 'HEAD' ? null : text, { headers: markdownHeaders(text, options) });
}
