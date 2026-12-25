import type { AgentGateway } from './gateway.ts';
import { escapeHtml } from './surfaces/guides.ts';
import { mergeVary } from './markdown.ts';
export { mergeVary } from './markdown.ts';

/**
 * Opt-in helpers for HOST pages (the site's own HTML), not the gateway's
 * routes: a server-renderable notice, head tags and response headers that
 * advertise the guides, catalog and Markdown alternatives this gateway
 * actually serves.
 *
 * They never load /webmcp.js: registering browser tools stays the host's own
 * decision, so a host can include the script exactly once itself.
 */

export interface DiscoveryLinks {
  llmsTxt?: string;
  aiCatalog?: string;
  agents?: string;
  agentsMarkdown?: string;
  mcp?: string;
  a2a?: string;
}

export interface DiscoveryLinkOptions {
  /** Emit absolute URLs (site.url + path) instead of root-relative paths. */
  absolute?: boolean;
  /** Share one page description between the HTML head and the Link header. */
  page?: DiscoveryPage;
}

export interface DiscoveryPage {
  /** Public URL of this page's Markdown representation, including any base path. */
  markdownUrl?: string;
  /** Override the external addresses of enabled surfaces behind a rewrite or proxy. */
  links?: Partial<DiscoveryLinks>;
}

export interface LinkEntry {
  url: string;
  rel: string;
  type?: string;
  title?: string;
}

// Host pages may sit outside the mounted gateway. Apply basePath only to
// the SDK's defaults. Hosts supply the complete public URL for rewrites.
function pageUrl(gateway: AgentGateway, value: string, absolute?: boolean): string {
  const path = value.startsWith('/') && !value.startsWith('//');
  if ((!path && !/^https?:\/\//i.test(value)) || /[\u0000-\u0020\u007f<>\\"]/.test(value)) {
    throw new TypeError('Discovery URLs must be encoded root-relative paths or absolute HTTP(S) URLs.');
  }
  const url = path ? new URL(value, gateway.options.site.url) : new URL(value);
  if (path && url.pathname.startsWith('//')) throw new TypeError('Ambiguous discovery path after resolution.');
  if (url.username || url.password) throw new TypeError('Discovery URLs must omit credentials.');
  return path && !absolute ? url.pathname + url.search + url.hash : url.href;
}

/** The discovery destinations this gateway actually serves. */
export function discoveryLinks(gateway: AgentGateway, options: DiscoveryLinkOptions = {}): DiscoveryLinks {
  const at = (...segments: string[]) => (options.absolute ? gateway.absolutePath(...segments) : gateway.path(...segments));
  const guides = gateway.options.guides;
  const links: DiscoveryLinks = {
    ...(gateway.options.surfaces.llmsTxt ? { llmsTxt: at('/llms.txt') } : {}),
    ...(gateway.options.surfaces.aiCatalog ? { aiCatalog: at('/.well-known/ai-catalog.json') } : {}),
    ...(guides?.agents ? { agents: at('/agents') } : {}),
    ...(guides?.agentsMarkdown ? { agentsMarkdown: at('/agents.md') } : {}),
    ...(gateway.options.surfaces.mcp ? { mcp: at('/mcp') } : {}),
    ...(gateway.options.surfaces.a2a ? { a2a: at('/a2a') } : {}),
  };
  for (const key of Object.keys(links) as (keyof DiscoveryLinks)[]) {
    const custom = options.page?.links?.[key];
    if (custom !== undefined) links[key] = pageUrl(gateway, custom, options.absolute);
  }
  return links;
}

function linkEntries(gateway: AgentGateway, links: DiscoveryLinks, options: DiscoveryLinkOptions): LinkEntry[] {
  const entries: LinkEntry[] = [];
  const guideRel = options.page ? 'service-doc' : 'alternate';
  if (links.llmsTxt) entries.push({ url: links.llmsTxt, rel: 'llms-txt', type: 'text/markdown' });
  if (links.agents) entries.push({ url: links.agents, rel: guideRel, type: 'text/html', title: 'Agent guide' });
  if (links.agentsMarkdown) entries.push({ url: links.agentsMarkdown, rel: guideRel, type: 'text/markdown', title: 'Agent guide (Markdown)' });
  if (links.aiCatalog) entries.push({ url: links.aiCatalog, rel: 'ai-catalog', type: 'application/ai-catalog+json' });
  if (links.mcp) entries.push({ url: links.mcp, rel: 'mcp' });
  if (links.a2a) entries.push({ url: links.a2a, rel: 'a2a' });
  if (options.page?.markdownUrl !== undefined) {
    entries.push({ url: pageUrl(gateway, options.page.markdownUrl, options.absolute), rel: 'alternate', type: 'text/markdown' });
  }
  return entries;
}

/** Split a Link header into its raw entries: commas inside <...> or quotes stay. */
function splitLinkHeader(value: string, delimiter = ','): string[] {
  const parts: string[] = [];
  let start = 0, angle = false, quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quoted && char === '\\') i++;
    else if (!angle && char === '"') quoted = !quoted;
    else if (!quoted && char === '<') angle = true;
    else if (!quoted && char === '>') angle = false;
    else if (char === delimiter && !angle && !quoted) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  if (start < value.length) parts.push(value.slice(start));
  return parts;
}

/** Parse RFC 8288 links. Parameter-like text inside a quoted title is not a relation. */
export function parseLinkHeader(value: string | null | undefined): LinkEntry[] {
  const entries: LinkEntry[] = [];
  for (const raw of splitLinkHeader(value ?? '')) {
    const part = raw.trim();
    const end = part.indexOf('>');
    if (!part.startsWith('<') || end < 1) continue;
    const fields = new Map<string, string>();
    for (const pair of splitLinkHeader(part.slice(end + 1), ';')) {
      const index = pair.indexOf('=');
      if (index < 1) continue;
      const name = pair.slice(0, index).trim().toLowerCase();
      if (fields.has(name) || !['rel', 'type', 'title'].includes(name)) continue;
      let field = pair.slice(index + 1).trim();
      if (field.startsWith('"')) {
        if (field.length < 2 || !field.endsWith('"')) continue;
        field = field.slice(1, -1).replace(/\\(.)/g, '$1');
      } else if (/\s/.test(field)) continue;
      fields.set(name, field);
    }
    const rel = fields.get('rel'), type = fields.get('type'), title = fields.get('title');
    if (rel) entries.push({ url: part.slice(1, end), rel, ...(type && { type }), ...(title && { title }) });
  }
  return entries;
}

function serializeLinkEntry(entry: LinkEntry): string {
  const quote = (value: string) => '"' + value.replace(/["\\]/g, '\\$&') + '"';
  let out = '<' + entry.url + '>; rel=' + quote(entry.rel);
  if (entry.type) out += '; type=' + quote(entry.type);
  if (entry.title) out += '; title=' + quote(entry.title);
  return out;
}

/**
 * Merge Link entries into an existing header, keeping one entry per rel+url.
 * Existing entries are copied verbatim: they may carry parameters this SDK
 * knows nothing about (`as`, a valueless `crossorigin`, a media query in a
 * quoted title), so re-serializing them would silently drop data. Only SDK
 * entries that are not already present are appended, so merging is idempotent.
 */
export function mergeLinkHeader(existing: string | null | undefined, entries: LinkEntry[]): string {
  const kept = splitLinkHeader(existing ?? '').map((part) => part.trim()).filter(Boolean);
  const seen = new Set(kept.flatMap((part) => parseLinkHeader(part)).map((entry) => `${entry.rel.toLowerCase()} ${entry.url}`));
  const appended: string[] = [];
  for (const entry of entries) {
    const key = `${entry.rel.toLowerCase()} ${entry.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    appended.push(serializeLinkEntry(entry));
  }
  return [...kept, ...appended].join(', ');
}

/**
 * Response headers for a host page: Link entries for available guides,
 * catalog and Markdown alternatives, merged with whatever the host already
 * sets. Vary gains Accept when a Markdown alternative is advertised.
 */
export function agentDiscoveryHeaders(
  gateway: AgentGateway,
  existing: DiscoveryLinkOptions & { link?: string | null; vary?: string | null } = {},
): { link?: string; vary?: string } {
  const links = discoveryLinks(gateway, existing);
  const entries = linkEntries(gateway, links, existing);
  const headers: { link?: string; vary?: string } = {};
  if (entries.length || existing.link) headers.link = mergeLinkHeader(existing.link, entries);
  const negotiate = existing.page ? existing.page.markdownUrl : links.agentsMarkdown;
  const vary = mergeVary(existing.vary, negotiate ? ['Accept'] : []);
  if (vary) headers.vary = vary;
  return headers;
}

/** Head tags for the host page's <head>. */
export function agentHeadTags(gateway: AgentGateway, options: DiscoveryLinkOptions = {}): string {
  const links = discoveryLinks(gateway, options);
  if (options.page) {
    return linkEntries(gateway, links, options).map(({ rel, type, title, url }) => [
      '<link rel="' + rel + '"',
      type ? ' type="' + type + '"' : '',
      title ? ' title="' + escapeHtml(title) + '"' : '',
      ' href="' + escapeHtml(url) + '">',
    ].join('')).join('\n');
  }
  // Preserve the original head tag set and order for callers without page options.
  const tags: string[] = [];
  if (links.aiCatalog) tags.push(`<link rel="ai-catalog" type="application/ai-catalog+json" href="${escapeHtml(links.aiCatalog)}">`);
  if (links.agents) tags.push(`<link rel="alternate" type="text/html" title="Agent guide" href="${escapeHtml(links.agents)}">`);
  if (links.agentsMarkdown) tags.push(`<link rel="alternate" type="text/markdown" title="Agent guide (Markdown)" href="${escapeHtml(links.agentsMarkdown)}">`);
  if (links.llmsTxt) tags.push(`<link rel="llms-txt" type="text/markdown" href="${escapeHtml(links.llmsTxt)}">`);
  return tags.join('\n');
}

export interface AgentNoticeOptions extends DiscoveryLinkOptions {
  /** Heading text; pass '' for no heading. Default: "For AI agents". */
  heading?: string;
  /** Class on the wrapping element. Default: "agentgate-notice". */
  className?: string;
  /** Site name shown in the lead sentence. Default: the gateway's site name. */
  siteName?: string;
}

/** A small server-renderable HTML notice linking the available destinations. */
export function agentNotice(gateway: AgentGateway, options: AgentNoticeOptions = {}): string {
  const links = discoveryLinks(gateway, options);
  const name = options.siteName ?? gateway.options.site.name;
  const heading = options.heading ?? 'For AI agents';
  const className = options.className ?? 'agentgate-notice';
  const items = [
    links.agents ? `<li><a href="${escapeHtml(links.agents)}">Agent guide</a></li>` : undefined,
    links.agentsMarkdown ? `<li><a href="${escapeHtml(links.agentsMarkdown)}">Agent guide (Markdown)</a></li>` : undefined,
    links.llmsTxt ? `<li><a href="${escapeHtml(links.llmsTxt)}">llms.txt</a></li>` : undefined,
    links.aiCatalog ? `<li><a href="${escapeHtml(links.aiCatalog)}">AI Catalog</a></li>` : undefined,
  ].filter((item): item is string => Boolean(item));

  return [
    `<aside class="${escapeHtml(className)}">`,
    heading ? `<p><strong>${escapeHtml(heading)}:</strong> ${escapeHtml(name)} publishes machine-readable descriptions of its public tools.</p>` : undefined,
    items.length ? `<ul>\n${items.join('\n')}\n</ul>` : undefined,
    '</aside>',
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
}
