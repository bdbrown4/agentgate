import type { AgentGateway } from '../gateway.ts';
import { anonymousPrincipal } from '../middleware.ts';
import { documentPaths } from '../traffic.ts';
import { json, type Principal } from '../types.ts';
import { VERSION } from '../version.ts';
import { MCP_MODERN_VERSION, MCP_PROTOCOL_VERSIONS, toolJsonSchema } from './mcp.ts';
import { A2A_AGENT_CARD_TYPE, AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE, SERVER_CARD_SCHEMA_URL } from './media-types.ts';

export { A2A_AGENT_CARD_TYPE, AI_CATALOG_TYPE, MCP_SERVER_CARD_TYPE, SERVER_CARD_SCHEMA_URL };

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

export const DEFAULT_AI_CATALOG_SPEC_VERSION = '0.9';

/** What an unauthenticated caller is: no identity, no scopes. Never a shared 'anon': see anonymousPrincipal(). */
export const ANONYMOUS: Principal = anonymousPrincipal();

/**
 * The MCP Server Card: our own card schema for the MCP endpoint at /mcp.
 * Like tools/list, it shows exactly what THIS caller may call: a keyed request
 * sees its scoped tools, an anonymous one only the public tools.
 * This is AgentGate's caller-specific TOOL card. The standard, public
 * connection card lives at buildMcpConnectionCard() instead - see there.
 */
export function buildMcpServerCard(gateway: AgentGateway, principal: Principal = ANONYMOUS): Record<string, unknown> {
  const mcp = gateway.options.mcp ?? {};
  const tools = gateway.visibleTools(principal);
  const resources = gateway.registry.resources.list().filter(item => gateway.canRead(principal, item));
  const prompts = gateway.registry.prompts.list().filter(item => gateway.canRead(principal, item));
  return {
    name: mcp.serverInfo?.name ?? gateway.options.site.name,
    description: gateway.options.site.description ?? `MCP server for ${gateway.options.site.name}.`,
    version: mcp.serverInfo?.version ?? VERSION,
    // Derived from the protocol revisions this SDK negotiates, never a literal:
    // the newest supported revision is what a fresh client should speak.
    protocolVersion: MCP_MODERN_VERSION,
    supportedProtocolVersions: supportedProtocolVersions(gateway),
    transport: { type: 'streamable-http', url: gateway.absolutePath('/mcp') },
    capabilities: {
      ...(tools.length ? { tools: { listChanged: false } } : {}),
      ...(resources.length ? { resources: { listChanged: false, subscribe: false } } : {}),
      ...(prompts.length ? { prompts: { listChanged: false } } : {}),
    },
    tools: tools.map(({ handler, ...tool }) => ({
      ...tool, inputSchema: toolJsonSchema(tool.inputSchema, mcp.jsonSchema),
    })),
    resources: resources.map(({ read, scopes, ...resource }) => resource),
    prompts: prompts.map(({ get, scopes, ...prompt }) => prompt),
  };
}

/** Every protocol revision this server negotiates: host extras first, then the SDK's. */
function supportedProtocolVersions(gateway: AgentGateway): string[] {
  return [...(gateway.options.mcp?.protocolVersions ?? []), ...MCP_PROTOCOL_VERSIONS];
}

const SERVER_CARD_NAME = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;

/** The server segment of a namespaced name: lowercase, schema-safe, never empty. */
function cardNameSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return slug || 'mcp';
}

/**
 * The card name in the schema's reverse-DNS form. An explicit serverInfo name
 * that already is namespaced is kept; otherwise the namespace comes from the
 * site hostname (example.com -> com.example) and the server from the identity
 * or site name.
 */
function connectionCardName(gateway: AgentGateway): string {
  const explicit = gateway.options.mcp?.serverInfo?.name;
  if (explicit && explicit.length <= 200 && SERVER_CARD_NAME.test(explicit)) return explicit;
  const host = new URL(gateway.options.site.url).hostname.split('.').reverse().join('.') || 'localhost';
  return `${host}/${cardNameSlug(explicit ?? gateway.options.site.name)}`;
}

/** A description the Server Card schema accepts: 1-100 characters. */
function connectionCardDescription(gateway: AgentGateway): string {
  const site = gateway.options.site;
  // JSON Schema counts Unicode code points. Slicing UTF-16 at 100 can
  // introduce a lone surrogate where the last character was an emoji.
  const source = (site.description ?? `MCP server for ${site.name}.`).trim();
  const points: string[] = [];
  for (const point of source) {
    if (points.length === 100) break;
    points.push(point);
  }
  return points.join('').trim() || 'MCP server.';
}

/**
 * The STANDARD MCP server card (SEP-2127): a public, cacheable document that
 * describes how to connect to the MCP endpoint - identity, transport,
 * protocol revisions and capabilities. It carries no caller identity, no
 * tool names and no counts, so every caller gets identical bytes and a shared
 * cache may store it. AgentGate's caller-specific tool card is a separate
 * document (buildMcpServerCard) and keeps private, no-store caching.
 *
 * The document validates against the official Server Card schema: `$schema`,
 * a namespaced `name`, a bounded `description`, `version` and `remotes[]` are
 * the schema's shape. `transport`, `protocolVersion`, `supportedProtocolVersions`
 * and `capabilities` stay for readers that predate `remotes[]`.
 */
export function buildMcpConnectionCard(gateway: AgentGateway): Record<string, unknown> {
  const mcp = gateway.options.mcp ?? {};
  const endpoint = gateway.absolutePath('/mcp');
  const versions = supportedProtocolVersions(gateway);
  const capabilities = {
    ...(gateway.registry.tools.list().length ? { tools: { listChanged: false } } : {}),
    ...(gateway.registry.resources.list().length ? { resources: { listChanged: false, subscribe: false } } : {}),
    ...(gateway.registry.prompts.list().length ? { prompts: { listChanged: false } } : {}),
  };
  return {
    $schema: SERVER_CARD_SCHEMA_URL,
    name: connectionCardName(gateway),
    description: connectionCardDescription(gateway),
    version: mcp.serverInfo?.version ?? VERSION,
    remotes: [{ type: 'streamable-http', url: endpoint, supportedProtocolVersions: versions }],
    protocolVersion: MCP_MODERN_VERSION,
    supportedProtocolVersions: versions,
    transport: { type: 'streamable-http', url: endpoint },
    capabilities,
  };
}

/**
 * Where the standard connection card is published: the host's configured
 * mcp.serverCardUrl when set (absolute, or resolved against the gateway root
 * so a base path is kept), else the SEP-2127 default <mcp-endpoint>/server-card.
 */
export function mcpServerCardUrl(gateway: AgentGateway): string {
  const configured = gateway.options.mcp?.serverCardUrl;
  if (!configured) return gateway.absolutePath(documentPaths['mcp-connection-card']);
  if (/^[a-z][a-z0-9+.-]*:/i.test(configured)) return configured;
  // path() normalizes a non-empty base path without a trailing slash. Treat
  // that prefix as a directory when resolving an operator's relative card.
  const root = gateway.absolutePath('/').replace(/\/+$/, '') + '/';
  return new URL(configured, root).toString();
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
      // The standard connection card, not the caller-specific tool card:
      // the catalog is public and must never point at a personalized document.
      url: mcpServerCardUrl(gateway),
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
      // llms.txt is served as Markdown (text/markdown; charset=utf-8), so the
      // catalog must not claim text/plain.
      type: 'text/markdown',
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

  gateway.document(gateway.path(documentPaths.catalog), () =>
    json(catalog(), 200, { 'content-type': `${AI_CATALOG_TYPE}; charset=utf-8` }),
  );

  if (gateway.options.surfaces.mcp) {
    // Standard connection card (SEP-2127): public, identical for every caller,
    // so unlike the tool card below it is cacheable.
    const connectionCard = () =>
      json(buildMcpConnectionCard(gateway), 200, {
        'content-type': `${MCP_SERVER_CARD_TYPE}; charset=utf-8`,
        'cache-control': 'public, max-age=300',
      });
    gateway.document(gateway.path(documentPaths['mcp-connection-card']), connectionCard);
    // Some clients look up this path directly without following the catalog.
    gateway.document(gateway.path(documentPaths['mcp-connection-alias']), connectionCard);

    gateway.document(gateway.path(documentPaths['mcp-tool-card']), async (req, resolveAuth) => {
      // Discovery must work without credentials: no key means the anonymous
      // view. A key that was SENT but is invalid gets the real 401 instead of
      // being silently downgraded.
      const auth = await resolveAuth();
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
    }, true);
  }
}
