import type { AgentGateway } from '../gateway.ts';
import { anonymousPrincipal } from '../middleware.ts';
import { json, type Principal } from '../types.ts';
import { VERSION } from '../version.ts';

// ── AI Catalog (https://ai-catalog.io/spec/) ─────────────────────────

export interface CatalogEntry {
  identifier: string;
  type: string;
  url?: string;
  data?: unknown;
  displayName?: string;
  description?: string;
  tags?: string[];
  version?: string;
}

export interface CatalogDocument {
  specVersion: string;
  host: { displayName: string; identifier?: string; documentationUrl?: string; logoUrl?: string };
  entries: CatalogEntry[];
  [key: string]: unknown;
}

export const AI_CATALOG_TYPE = 'application/ai-catalog+json';
export const MCP_SERVER_CARD_TYPE = 'application/mcp-server-card+json';
export const A2A_AGENT_CARD_TYPE = 'application/a2a-agent-card+json';
export const DEFAULT_AI_CATALOG_SPEC_VERSION = '0.9';

/** What an unauthenticated caller is: no identity, no scopes. Never a shared 'anon': see anonymousPrincipal(). */
export const ANONYMOUS: Principal = anonymousPrincipal();

/**
 * The MCP Server Card: our own card schema for the MCP endpoint at /mcp.
 * Like tools/list, it shows exactly what THIS caller may call: a keyed request
 * sees its scoped tools, an anonymous one only the public tools.
 */
export function buildMcpServerCard(gateway: AgentGateway, principal: Principal = ANONYMOUS): Record<string, unknown> {
  const mcp = gateway.options.mcp ?? {};
  const tools = gateway.visibleTools(principal);
  const resources = gateway.registry.resources.list();
  const prompts = gateway.registry.prompts.list();
  return {
    name: mcp.serverInfo?.name ?? gateway.options.site.name,
    description: gateway.options.site.description ?? `MCP server for ${gateway.options.site.name}.`,
    version: mcp.serverInfo?.version ?? VERSION,
    protocolVersion: '2025-06-18',
    transport: { type: 'streamable-http', url: gateway.absolutePath('/mcp') },
    capabilities: {
      ...(tools.length ? { tools: { listChanged: false } } : {}),
      ...(resources.length ? { resources: { listChanged: false, subscribe: false } } : {}),
      ...(prompts.length ? { prompts: { listChanged: false } } : {}),
    },
    tools: tools.map(({ handler, ...tool }) => tool),
    resources: resources.map(({ read, ...resource }) => resource),
    prompts: prompts.map(({ get, ...prompt }) => prompt),
  };
}

/** Build the AI Catalog document from everything the gateway exposes. */
export function buildAiCatalog(gateway: AgentGateway): CatalogDocument {
  const site = gateway.options.site;
  const hostname = new URL(site.url).hostname;
  const options = gateway.options.aiCatalog ?? {};
  const entries: CatalogEntry[] = [];

  if (gateway.options.surfaces.mcp) {
    entries.push({
      identifier: `urn:air:${hostname}:gateway:mcp`,
      displayName: `${site.name} MCP server`,
      description: 'Model Context Protocol server (Streamable HTTP) exposing this site\'s tools.',
      type: MCP_SERVER_CARD_TYPE,
      url: gateway.absolutePath('/.well-known/mcp-server-card.json'),
    });
  }
  if (gateway.options.surfaces.a2a) {
    entries.push({
      identifier: `urn:air:${hostname}:gateway:a2a`,
      displayName: `${site.name} A2A agent`,
      description: 'Agent-to-Agent endpoint for delegated tasks.',
      type: A2A_AGENT_CARD_TYPE,
      url: gateway.absolutePath('/.well-known/agent-card.json'),
    });
  }
  if (gateway.options.surfaces.llmsTxt) {
    entries.push({
      identifier: `urn:air:${hostname}:gateway:llms-txt`,
      displayName: 'llms.txt',
      description: 'Markdown map of this site for language models.',
      type: 'text/plain',
      url: gateway.absolutePath('/llms.txt'),
    });
  }
  entries.push(...(options.entries ?? []));

  return {
    specVersion: options.specVersion ?? DEFAULT_AI_CATALOG_SPEC_VERSION,
    host: { displayName: site.name, identifier: hostname },
    entries,
  };
}

/** HTML <link> tag a site can drop into <head> so agents discover the catalog. */
export function catalogLinkTag(gateway: AgentGateway): string {
  return `<link rel="ai-catalog" href="${gateway.path('/.well-known/ai-catalog.json')}">`;
}

/** robots.txt lines advertising the catalog (Agentmap directive). */
export function agentRobotsTxt(gateway: AgentGateway): string {
  return `# Agent discovery\nAgentmap: ${gateway.absolutePath('/.well-known/ai-catalog.json')}\n`;
}

/**
 * The server card is per-caller (it lists exactly what THIS caller may call),
 * so it must never be stored by a shared cache: private, no-store, and Vary on
 * both identity headers so a cache that ignores no-store still keys correctly.
 * The generic catalog stays cacheable - it is identical for every caller.
 */
const CARD_CACHE_HEADERS = {
  'cache-control': 'private, no-store',
  vary: 'Authorization, X-API-Key',
};

function cardJson(gateway: AgentGateway, principal: Principal): Response {
  return json(buildMcpServerCard(gateway, principal), 200, {
    'content-type': `${MCP_SERVER_CARD_TYPE}; charset=utf-8`,
    ...CARD_CACHE_HEADERS,
  });
}

export function mountAiCatalog(gateway: AgentGateway): void {
  const catalog = () => buildAiCatalog(gateway);

  gateway.route('GET', gateway.path('/.well-known/ai-catalog.json'), () =>
    json(catalog(), 200, { 'content-type': `${AI_CATALOG_TYPE}; charset=utf-8` }),
  );

  if (gateway.options.surfaces.mcp) {
    gateway.route('GET', gateway.path('/.well-known/mcp-server-card.json'), async (req) => {
      // Discovery must work without credentials: no key means the anonymous
      // view. A key that was SENT but is invalid gets the real 401 instead of
      // being silently downgraded.
      const auth = await gateway.requireAuth(req);
      const sentKey = Boolean(req.headers.get('x-api-key') ?? req.headers.get('authorization'));
      if ('response' in auth) {
        if (sentKey) {
          // The rejection is about the caller's credential: keep it out of
          // shared caches for the same reason as the personalized card.
          const rejected = new Response(auth.response.body, auth.response);
          rejected.headers.set('cache-control', CARD_CACHE_HEADERS['cache-control']);
          rejected.headers.append('vary', CARD_CACHE_HEADERS.vary);
          return rejected;
        }
        return cardJson(gateway, ANONYMOUS);
      }
      return cardJson(gateway, auth.principal);
    });
  }
}
