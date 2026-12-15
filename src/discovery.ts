import type { AgentGateway } from './gateway.ts';
import { escapeHtml } from './surfaces/guides.ts';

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
}

export interface LinkEntry {
  url: string;
  rel: string;
  type?: string;
  title?: string;
}

/** The discovery destinations this gateway actually serves. */
export function discoveryLinks(gateway: AgentGateway, options: DiscoveryLinkOptions = {}): DiscoveryLinks {
  const at = (...segments: string[]) => (options.absolute ? gateway.absolutePath(...segments) : gateway.path(...segments));
  const guides = gateway.options.guides;
  return {
    ...(gateway.options.surfaces.llmsTxt ? { llmsTxt: at('/llms.txt') } : {}),
    ...(gateway.options.surfaces.aiCatalog ? { aiCatalog: at('/.well-known/ai-catalog.json') } : {}),
    ...(guides?.agents ? { agents: at('/agents') } : {}),
    ...(guides?.agentsMarkdown ? { agentsMarkdown: at('/agents.md') } : {}),
    ...(gateway.options.surfaces.mcp ? { mcp: at('/mcp') } : {}),
    ...(gateway.options.surfaces.a2a ? { a2a: at('/a2a') } : {}),
  };
}

function linkEntries(links: DiscoveryLinks): LinkEntry[] {
  const entries: LinkEntry[] = [];
  if (links.llmsTxt) entries.push({ url: links.llmsTxt, rel: 'llms-txt', type: 'text/markdown' });
  if (links.agents) entries.push({ url: links.agents, rel: 'alternate', type: 'text/html', title: 'Agent guide' });
  if (links.agentsMarkdown) entries.push({ url: links.agentsMarkdown, rel: 'alternate', type: 'text/markdown', title: 'Agent guide (Markdown)' });
  if (links.aiCatalog) entries.push({ url: links.aiCatalog, rel: 'ai-catalog', type: 'application/ai-catalog+json' });
  if (links.mcp) entries.push({ url: links.mcp, rel: 'mcp' });
  if (links.a2a) entries.push({ url: links.a2a, rel: 'a2a' });
  return entries;
}

/** Split a Link header into its raw entries: commas inside <...> or quotes stay. */
function splitLinkHeader(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inAngle = false;
  let inQuotes = false;
  for (const char of value) {
    if (char === '<') inAngle = true;
    else if (char === '>') inAngle = false;
    else if (char === '"') inQuotes = !inQuotes;
    if (char === ',' && !inAngle && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/** Parse an RFC 8288 Link header into entries (tolerant of unquoted params). */
export function parseLinkHeader(value: string | null | undefined): LinkEntry[] {
  if (!value) return [];
  const entries: LinkEntry[] = [];
  for (const part of splitLinkHeader(value)) {
    const match = /^\s*<([^>]*)>\s*(.*)$/.exec(part);
    if (!match) continue;
    const [, url, rest] = match;
    const param = (name: string) => {
      const found = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;,\\s]+))`, 'i').exec(rest);
      return found ? (found[1] ?? found[2]) : undefined;
    };
    const rel = param('rel');
    if (!rel) continue;
    const type = param('type');
    const title = param('title');
    entries.push({ url, rel, ...(type ? { type } : {}), ...(title ? { title } : {}) });
  }
  return entries;
}

function serializeLinkEntry(entry: LinkEntry): string {
  let out = `<${entry.url}>; rel="${entry.rel}"`;
  if (entry.type) out += `; type="${entry.type}"`;
  if (entry.title) out += `; title="${entry.title}"`;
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

/**
 * Response headers for a host page: Link entries for available guides,
 * catalog and Markdown alternatives, merged with whatever the host already
 * sets. Vary gains Accept when a Markdown alternative is advertised.
 */
export function agentDiscoveryHeaders(
  gateway: AgentGateway,
  existing: { link?: string | null; vary?: string | null } = {},
): { link?: string; vary?: string } {
  const links = discoveryLinks(gateway);
  const entries = linkEntries(links);
  const headers: { link?: string; vary?: string } = {};
  if (entries.length) headers.link = mergeLinkHeader(existing.link, entries);
  const vary = mergeVary(existing.vary, links.agentsMarkdown ? ['Accept'] : []);
  if (vary) headers.vary = vary;
  return headers;
}

/** Head tags for the host page's <head>. */
export function agentHeadTags(gateway: AgentGateway, options: DiscoveryLinkOptions = {}): string {
  const links = discoveryLinks(gateway, options);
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
