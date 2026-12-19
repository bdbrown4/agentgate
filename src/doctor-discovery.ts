import type { DoctorCheck } from './doctor.ts';
import { isRecord } from './doctor-tools.ts';
import { AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE } from './surfaces/media-types.ts';

const CATALOG = '/.well-known/ai-catalog.json';
const ALIAS = '/.well-known/mcp/server-card.json';
const OFFICIAL = 'io.modelcontextprotocol.registry/official';

/** Compare concrete connection targets only. Never resolve a template, follow a
 * remote from the registry or interpret a personalized tool inventory as a card. */
function connectionUrl(value: unknown, origin?: string): string | undefined {
  if (typeof value !== 'string' || /[{}#]/.test(value) || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  // Allow the same local development server as Doctor's target. A public
  // registry listing and all external links always require HTTPS.
  const local = url.origin === origin && url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:' || local) return url.href;
}

function remoteUrls(card: unknown, origin?: string) {
  const urls = new Set<string>();
  if (isRecord(card) && Array.isArray(card.remotes)) {
    for (const remote of card.remotes) {
      if (!isRecord(remote) || remote.type !== 'streamable-http') continue;
      const url = connectionUrl(remote.url, origin);
      if (url) urls.add(url);
    }
  }
  return urls;
}

type AnonymousGet = (target: string, accept: string) => Promise<{ status: number; contentType: string; body: string }>;
interface Route {
  remotes: Set<string>;
  problem?: string;
  missing?: boolean;
}

/** Resolve just the root documents a domain-only client can read. No page
 * links, caller credentials or base-path fallbacks are inputs to this lookup. */
export async function domainDiscovery(origin: string, catalogEnabled: boolean, get: AnonymousGet) {
  const read = async (target: string, type: string) => {
    let result: Awaited<ReturnType<AnonymousGet>>;
    try {
      result = await get(target, type + ', application/json;q=0.8');
    } catch {
      return { problem: 'could not read the document within the request limits' };
    }
    if (result.status !== 200) return { problem: 'HTTP ' + result.status, missing: result.status === 404 };
    const mime = result.contentType.split(';')[0].trim().toLowerCase();
    if (mime !== type && mime !== 'application/json') return { problem: 'unexpected media type' };
    try {
      return { data: JSON.parse(result.body) as unknown };
    } catch {
      return { problem: 'invalid JSON' };
    }
  };

  const catalog: Route = { remotes: new Set() };
  if (catalogEnabled) {
    const result = await read(origin + CATALOG, AI_CATALOG_TYPE);
    const entries = isRecord(result.data) && Array.isArray(result.data.entries) ? result.data.entries : [];
    const targets = new Set<string>();
    const collect = (card: unknown) => {
      for (const url of remoteUrls(card, origin)) catalog.remotes.add(url);
    };
    for (const entry of entries) {
      if (!isRecord(entry) || entry.type !== MCP_SERVER_CARD_TYPE) continue;
      if (entry.data !== undefined) {
        if (entry.url === undefined) collect(entry.data);
        continue;
      }
      const target = connectionUrl(entry.url, origin);
      // Bound the additional fan-out even for large catalogs with repeated entries.
      if (target && targets.size < 8) targets.add(target);
    }
    for (const target of targets) {
      const card = await read(target, MCP_SERVER_CARD_TYPE);
      if (card.problem) catalog.problem ??= 'linked card returned ' + card.problem;
      collect(card.data);
    }
    catalog.problem ??= result.problem ?? 'no usable Streamable HTTP remote in the catalog cards';
  }
  const result = await read(origin + ALIAS, MCP_SERVER_CARD_TYPE);
  const alias: Route = {
    remotes: remoteUrls(result.data, origin), missing: result.missing,
    problem: result.problem ?? 'no usable Streamable HTTP remote',
  };
  return { catalog, alias, catalogEnabled };
}

export function domainChecks(
  { catalog, alias, catalogEnabled }: Awaited<ReturnType<typeof domainDiscovery>>, endpoint?: string,
): DoctorCheck[] {
  const matches = (route: Route) => !!endpoint && route.remotes.has(endpoint);
  const reason = (route: Route) => route.remotes.size ? 'no remote matches the selected endpoint' : route.problem;
  const primary = matches(catalog);
  const fallback = matches(alias);
  const via = primary ? CATALOG : fallback ? ALIAS : undefined;
  const catalogResult = catalogEnabled ? CATALOG + ' — ' + reason(catalog) : 'AI Catalog disabled';
  return [{
    id: 'domain-root.mcp', title: 'MCP discovery from the domain root',
    status: primary || (fallback && !catalogEnabled) ? 'pass' : fallback ? 'warn' : 'fail',
    expected: 'a public root document leading to the selected Streamable HTTP endpoint',
    observed: via ? 'matched via ' + via + (primary ? '' : ' (' + catalogResult + ')')
      : catalogResult + ', ' + ALIAS + ' — ' + reason(alias),
    ...(!primary && catalogEnabled && {
      remediation: 'Serve an anonymous AI Catalog at ' + CATALOG + ' with the MCP connection card linked or inline.',
    }),
  }, {
    id: 'domain-root.alias', title: 'Optional MCP connection card alias',
    status: fallback ? 'pass' : alias.missing ? 'skip' : 'warn',
    observed: ALIAS + ' — ' + (fallback ? 'matches the selected endpoint' : reason(alias)),
  }];
}

/** Registry metadata is evidence only. Its URLs are never passed to a client. */
export function registryCheck(name: string, endpoint: string | undefined, document: unknown, problem?: string): DoctorCheck {
  const server = isRecord(document) && isRecord(document.server) ? document.server : undefined;
  const meta = isRecord(document) && isRecord(document._meta) ? document._meta[OFFICIAL] : undefined;
  if (!problem) {
    if (!server || server.name !== name || typeof server.version !== 'string' || !server.version.trim()) {
      problem = 'no matching versioned server record';
    } else if (!isRecord(meta) || meta.status !== 'active' || ('isLatest' in meta && meta.isLatest !== true)) {
      problem = 'latest listing is not confirmed active';
    } else if (!endpoint || !remoteUrls(server).has(endpoint)) {
      problem = 'no Streamable HTTP remote matches the selected endpoint';
    }
  }
  return {
    id: 'registry.mcp', title: 'Official MCP Registry listing',
    status: problem ? 'fail' : 'pass',
    expected: 'an active latest listing for this name and Streamable HTTP endpoint',
    observed: name + ' — ' + (problem ?? 'active listing matches the selected endpoint'),
    ...(problem && { remediation: 'Check the registry name, publication status and remote URL in server.json.' }),
  };
}
