import type { DiscoverySource, DoctorSurface } from './doctor.ts';
import { stripInert } from './doctor-text.ts';
import { UCP_PROFILE_PATH } from './doctor-ucp.ts';
import type { LinkEntry } from './discovery.ts';

export interface FoundLink {
  href: string;
  source: DiscoverySource;
  /** Present only in a client-side script: invisible without JS. */
  requiresJs?: boolean;
}

const decodeEntities = (value: string) =>
  value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? decodeEntities(match[2] ?? match[3] ?? match[4] ?? '') : undefined;
}

export function htmlLinks(html: string, inspectHead: boolean) {
  const anchors: string[] = [];
  const mcpLinks: string[] = [];
  const scripts: string[] = [];
  const visible = stripInert(html, scripts);
  const metadata: string[] = [];
  for (const tag of visible.match(/<(?:a|link)\b[^<>]*>/gi) ?? []) {
    const href = attr(tag, 'href');
    if (!href) continue;
    (/^<a\b/i.test(tag) ? anchors : metadata).push(href);
    if (attr(tag, 'rel')?.toLowerCase().split(/\s+/).includes('mcp')) mcpLinks.push(href);
  }
  return { anchors, metadata, mcpLinks, scripts, head: inspectHead ? initialLinks(visible) : [] };
}

export type DestinationKey =
  | 'guides.agents'
  | 'guides.agents-md'
  | 'llms-txt'
  | 'ai-catalog'
  | 'mcp.endpoint'
  | 'mcp.tool-card'
  | 'a2a.agent-card';

export const DESTINATIONS: Record<
  DestinationKey,
  { title: string; matches: (pathname: string) => boolean; conventional: (url: URL) => string[] }
> = {
  'guides.agents': {
    title: 'Agent guide (/agents)',
    matches: (p) => /\/agents$/.test(p),
    conventional: (url) => [new URL('agents', directory(url)).toString()],
  },
  'guides.agents-md': {
    title: 'Agent guide Markdown (/agents.md)',
    matches: (p) => /\/agents\.md$/.test(p),
    conventional: (url) => [new URL('agents.md', directory(url)).toString()],
  },
  'llms-txt': {
    title: 'llms.txt',
    matches: (p) => /\/llms\.txt$/.test(p),
    conventional: (url) => [new URL('llms.txt', directory(url)).toString()],
  },
  'ai-catalog': {
    title: 'AI Catalog',
    matches: (p) => p.endsWith('/.well-known/ai-catalog.json'),
    conventional: (url) => [new URL('/.well-known/ai-catalog.json', url).toString()],
  },
  'mcp.endpoint': {
    title: 'MCP endpoint',
    matches: (p) => /\/mcp$/.test(p),
    conventional: (url) => [new URL('mcp', directory(url)).toString()],
  },
  'mcp.tool-card': {
    title: 'MCP tool card',
    matches: (p) => p.endsWith('/.well-known/mcp-server-card.json'),
    conventional: (url) => [new URL('/.well-known/mcp-server-card.json', url).toString()],
  },
  'a2a.agent-card': {
    title: 'A2A agent card',
    matches: (p) => p.endsWith('/.well-known/agent-card.json') || p.endsWith('/.well-known/agent.json'),
    conventional: (url) => [new URL('/.well-known/agent-card.json', url).toString()],
  },
};

export const SURFACE_OF: Record<DestinationKey, DoctorSurface> = {
  'guides.agents': 'guides',
  'guides.agents-md': 'guides',
  'llms-txt': 'llmsTxt',
  'ai-catalog': 'aiCatalog',
  'mcp.endpoint': 'mcp',
  'mcp.tool-card': 'mcp',
  'a2a.agent-card': 'a2a',
};

// Object.entries erases the checked keys of a record. Keep this one cast
// at the declaration so every consumer walks the same ordered entries.
export const destinations = Object.entries(DESTINATIONS) as [
  DestinationKey,
  (typeof DESTINATIONS)[DestinationKey],
][];

function directory(url: URL): URL {
  const copy = new URL(url.toString());
  if (!copy.pathname.endsWith('/'))
    copy.pathname = copy.pathname.slice(0, copy.pathname.lastIndexOf('/') + 1);
  return copy;
}

function linkPath(url: URL): string {
  const path = url.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

export function classify(url: URL, base: URL): DestinationKey | undefined {
  if (url.origin !== base.origin) return undefined;
  const pathname = linkPath(url);
  for (const [key, destination] of destinations) {
    if (destination.matches(pathname)) return key;
  }
  return undefined;
}

export function mediaType(value: string): string {
  return value.split(';')[0].trim().toLowerCase();
}

const relSurface: Record<string, DoctorSurface> = {
  'ai-catalog': 'aiCatalog',
  'llms-txt': 'llmsTxt',
  'service-doc': 'guides',
  mcp: 'mcp',
  a2a: 'a2a',
};

export function pageLinks(entries: LinkEntry[], base: string, disabled: Set<DoctorSurface>) {
  const links = new Set<string>();
  for (const { rel, type, url } of entries) {
    const mime = mediaType(type ?? '');
    for (const name of new Set(rel.toLowerCase().split(/\s+/))) {
      if (
        name === 'alternate'
          ? mime !== 'text/markdown'
          : !Object.hasOwn(relSurface, name) || disabled.has(relSurface[name])
      )
        continue;
      try {
        links.add([name, mime, new URL(url, base).href].join(' '));
      } catch {
        /* a malformed link cannot match a required destination */
      }
    }
  }
  return links;
}

function initialLinks(visible: string): LinkEntry[] {
  const start = /<head\b[^<>]*>/i.exec(visible);
  if (!start) return [];
  const rest = visible.slice(start.index + start[0].length);
  const end = rest.search(/<\/head\s*>/i);
  if (end < 0) return [];
  return [...rest.slice(0, end).matchAll(/<link\b[^<>]*>/gi)].flatMap(([tag]) => {
    const url = attr(tag, 'href');
    const rel = attr(tag, 'rel');
    return url && rel ? [{ url, rel, type: attr(tag, 'type') }] : [];
  });
}

/** A public route can be rewritten, e.g. /shop/guide.md instead of /agents.md. */
function discoveryRoute(link: LinkEntry): DestinationKey | undefined {
  const rels = link.rel.toLowerCase().split(/\s+/);
  if (rels.includes('mcp')) return 'mcp.endpoint';
  if (rels.includes('ai-catalog')) return 'ai-catalog';
  if (rels.includes('llms-txt')) return 'llms-txt';
  if (rels.includes('service-doc')) {
    const type = mediaType(link.type ?? '');
    if (type === 'text/markdown') return 'guides.agents-md';
    if (type === 'text/html') return 'guides.agents';
  }
}

export function advertisesMcp(entries: LinkEntry[], base: URL, endpoint: URL) {
  return entries.some(
    (link) =>
      discoveryRoute(link) === 'mcp.endpoint' &&
      URL.canParse(link.url, base) &&
      new URL(link.url, base).href === endpoint.href,
  );
}

type ParsedPage = ReturnType<typeof htmlLinks>;

function explicitRoutes(
  parsed: ParsedPage,
  headerEntries: LinkEntry[],
  pageUrl: URL,
  hosted: boolean,
  inspectDocuments: boolean,
) {
  const routes = new Map<string, DestinationKey>();
  let externalEndpoint: string | undefined;
  for (const link of [...parsed.head, ...headerEntries]) {
    const key = discoveryRoute(link);
    if (!key || !URL.canParse(link.url, pageUrl)) continue;
    if (!inspectDocuments && key !== 'mcp.endpoint' && key !== 'ai-catalog') continue;
    const destination = new URL(link.url, pageUrl);
    if (destination.origin === pageUrl.origin) routes.set(destination.href, key);
    else if (hosted && key === 'mcp.endpoint') externalEndpoint ??= destination.href;
  }
  // The local CLI also reads explicit relations on anchors and outside a
  // head element. Preserve the narrower hosted Doctor transport contract.
  if (hosted) return { routes, externalEndpoint };
  for (const href of parsed.mcpLinks) {
    if (!URL.canParse(href, pageUrl)) continue;
    const destination = new URL(href, pageUrl);
    if (destination.origin === pageUrl.origin) routes.set(destination.href, 'mcp.endpoint');
  }
  return { routes, externalEndpoint };
}

const sourceRank: Record<DiscoverySource, number> = {
  'body-link': 0,
  'head-metadata': 1,
  'http-header': 2,
  'conventional-fallback': 3,
  'ai-catalog': 4,
};

interface LinkOptions {
  hosted: boolean;
  inspectDocuments: boolean;
}

// Resolve relative links against the final homepage. Conventional script paths
// and the anonymous UCP profile stay anchored to the original site URL.
export function findSiteLinks(
  parsed: ParsedPage,
  headerEntries: LinkEntry[],
  pageUrl: URL,
  url: URL,
  { hosted, inspectDocuments }: LinkOptions,
) {
  const { routes, externalEndpoint } = explicitRoutes(
    parsed,
    headerEntries,
    pageUrl,
    hosted,
    inspectDocuments,
  );
  const ucpTarget = new URL(UCP_PROFILE_PATH, url.origin).href;
  let ucpAdvertised = false;
  const found = new Map<DestinationKey, FoundLink>();
  const pageEndpoint = new URL('mcp', directory(pageUrl)).pathname;
  let bestEndpointRank = 3;
  const record = (href: string, source: DiscoverySource) => {
    if (!URL.canParse(href, pageUrl)) return;
    const resolved = new URL(href, pageUrl);
    if (resolved.pathname === UCP_PROFILE_PATH) {
      if (resolved.href === ucpTarget) ucpAdvertised = true;
      return;
    }
    const route = routes.get(resolved.href);
    const key =
      hosted || route === 'mcp.endpoint'
        ? (route ?? classify(resolved, pageUrl))
        : (classify(resolved, pageUrl) ?? route);
    if (!key) return;
    const existing = found.get(key);
    // An explicit endpoint beats a suffix guess. For plain links prefer
    // the conventional path, but keep a sole /api/mcp discoverable.
    const lowerPriority = existing && sourceRank[existing.source] <= sourceRank[source];
    if (key === 'mcp.endpoint') {
      const path = hosted ? resolved.pathname.replace(/\/$/, '') : linkPath(resolved);
      const conventional = path === '/mcp' || path === pageEndpoint;
      // The hosted transport only trusts custom endpoints via metadata.
      if (hosted && !route && (source !== 'body-link' || !conventional)) return;
      const order = route ? 0 : conventional ? 1 : 2;
      if (order > bestEndpointRank || (order === bestEndpointRank && lowerPriority)) return;
      bestEndpointRank = order;
    } else if (lowerPriority) return;
    found.set(key, { href, source });
  };
  for (const href of parsed.anchors) record(href, 'body-link');
  for (const href of parsed.metadata) record(href, 'head-metadata');
  for (const entry of headerEntries) record(entry.url, 'http-header');
  // Links that only exist inside client-side script are not discoverable
  // without running JS: remember them, but never as a body link.
  for (const [key, destination] of destinations) {
    if (hosted || found.has(key)) continue;
    const path = destination
      .conventional(url)
      .map((candidate) => new URL(candidate).pathname)
      .find((candidate) => parsed.scripts.some((script) => script.includes(candidate)));
    if (path) found.set(key, { href: path, source: 'head-metadata', requiresJs: true });
  }

  return { found, externalEndpoint, ucpTarget, ucpAdvertised };
}
