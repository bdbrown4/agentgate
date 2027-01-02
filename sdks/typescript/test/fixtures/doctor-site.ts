import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAgentGateway, buildMcpConnectionCard, agentDiscoveryHeaders, agentHeadTags, agentNotice } from '../../src/index.ts';
import type { AgentGateway } from '../../src/gateway.ts';
import { nodeHandler } from '../../src/adapters/node.ts';
import { markdownHeaders, prefersMarkdown } from '../../src/markdown.ts';

/**
 * SDK-owned HTTP fixture for AgentGate Doctor and URL-only client tests.
 *
 * It runs a real gateway over real HTTP with: one anonymous, deterministic,
 * read-only tool; one scoped tool; host-managed browser registration (the
 * fixture page loads /webmcp.js itself - the discovery helpers never do);
 * and a configurable base path.
 *
 * Failure modes are opt-in so one fixture covers the whole Doctor matrix:
 * metadata-only discovery, a broken link, a stale (inconsistent) guide, an
 * authenticated MCP endpoint, a hanging endpoint and disabled surfaces.
 */
export interface DoctorSiteOptions {
  /** Serve host-page discovery and a negotiated homepage through the SDK helpers. */
  frontDoor?: boolean;
  /** Allow a fixture to inspect requests or model a host response before dispatch. */
  onRequest?: (req: IncomingMessage, res: ServerResponse) => void;
  /** Mount the gateway under this prefix, e.g. '/gateway'. */
  basePath?: string;
  /** Advertise destinations only in <head> metadata, never as body links. */
  metadataOnly?: boolean;
  /** Serve this stale Markdown at /agents.md instead of the live guide. */
  staleGuideMarkdown?: string;
  /** Require the fixture key on the MCP endpoint. */
  requireMcpAuth?: boolean;
  /** Accept no response from /mcp until the client gives up. */
  hangMcp?: boolean;
  /** Turn gateway surfaces off. */
  surfaces?: { mcp?: boolean; a2a?: boolean; llmsTxt?: boolean; aiCatalog?: boolean };
  /** Leave the guides off (the pre-2.1 homepage), default on. */
  guides?: boolean;
  /** Advertise the Markdown guide but answer 404 at its URL (a broken link). */
  brokenGuide?: boolean;
  /** Redirect /agents.md to the same server under the `localhost` hostname (a cross-origin hop). */
  crossOriginRedirect?: boolean;
  /** Refuse server/discover so clients must fall back to the legacy initialize handshake. */
  legacyHandshakeOnly?: boolean;
  /** Advertise nothing on the homepage at all (no anchors, no head metadata): the pre-helper site. */
  discoveryHelpers?: boolean;
  /**
   * How the homepage advertises destinations: 'off' (nothing), 'helpers' (the
   * shipped SDK helpers: Link header + <head> tags + body notice) or 'manual'
   * (hand-written anchors, the default). Overrides discoveryHelpers.
   */
  homepageMode?: 'off' | 'helpers' | 'manual';
  /** Keep MCP (endpoint and tool card) off the homepage, default on. The catalog still advertises it. */
  mcpHomepageLink?: boolean;
  /** Override the connection card the AI Catalog's MCP entry points at. */
  mcpCard?: {
    layout?: 'remotes';
    /** Remote URL to advertise instead of the real MCP endpoint. */
    remoteUrl?: string;
    /** Versions the card claims (remote level for remotes[], top level otherwise). */
    supportedProtocolVersions?: string[];
  };
  /** Override the MCP server identity (name/version) the connection card advertises. */
  mcpServerInfo?: { name?: string; version?: string };
  /** Also serve the MCP endpoint at this alternate path. */
  mcpAltPath?: string;
  /** Answer 405 to POSTs on the default /mcp endpoint, so only an advertised remote can work. */
  mcpPostOnlyAtAlt?: boolean;
}

export interface DoctorSite {
  /** The homepage URL (includes the base path). */
  url: string;
  origin: string;
  gateway: AgentGateway;
  /** The key the fixture accepts on the MCP endpoint. */
  key: string;
  /** How many business tool handlers actually ran. */
  toolCalls: number;
  close(): Promise<void>;
}

export async function startDoctorSite(options: DoctorSiteOptions = {}): Promise<DoctorSite> {
  const key = 'fixture-key';
  const counters = { toolCalls: 0 };
  let gateway: AgentGateway;
  let handler!: ReturnType<typeof nodeHandler>;
  // Paths as the gateway serves them: the base path prefixes every surface.
  const at = (path: string) => (path === '/' ? gateway.options.basePath || '/' : `${gateway.options.basePath}${path}`);

  const server: Server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://fixture.invalid').pathname;
    const base = gateway.options.basePath;

    const handling = options.onRequest?.(req, res);
    if (handling !== undefined) await handling;
    if (res.writableEnded) return;
    if ((req.method === 'GET' || (options.frontDoor && req.method === 'HEAD')) && (pathname === at('/') || pathname === base || pathname === `${base}/`)) {
      if (options.frontDoor && prefersMarkdown(req.headers.accept ?? null)) {
        const body = '# Doctor Fixture\n\nFixture menu\n';
        markdownHeaders(body, { tokens: true }).forEach((value, key) => res.setHeader(key, value));
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      const page = homepage();
      for (const [name, value] of Object.entries(page.headers)) res.setHeader(name, value);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(page.html);
      return;
    }
    if (req.method === 'GET' && options.staleGuideMarkdown && pathname === at('/agents.md')) {
      res.setHeader('content-type', 'text/markdown; charset=utf-8');
      res.end(options.staleGuideMarkdown);
      return;
    }
    if (req.method === 'GET' && options.brokenGuide && pathname === at('/agents.md')) {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('not found');
      return;
    }
    if (req.method === 'GET' && options.crossOriginRedirect && pathname === at('/agents.md') && (req.headers.host ?? '').startsWith('127.0.0.1')) {
      // localhost and 127.0.0.1 are different origins even though they reach this server.
      res.statusCode = 302;
      res.setHeader('location', `http://localhost:${port}${at('/agents.md')}`);
      res.end();
      return;
    }
    if (options.hangMcp && pathname === at('/mcp')) {
      // Hold the connection until the client aborts; Doctor's timeout must win.
      const timer = setTimeout(() => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      }, 30_000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (options.legacyHandshakeOnly && req.method === 'POST' && pathname === at('/mcp') && req.headers['mcp-method'] === 'server/discover') {
      // Refuse the modern handshake; the client must fall back to initialize.
      res.setHeader('content-type', 'application/json');
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id } = JSON.parse(body);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }
    if (options.mcpCard && req.method === 'GET' && pathname === at('/mcp/server-card')) {
      // The standard connection card, in the SEP-2127 remotes[] form.
      const base = buildMcpConnectionCard(gateway) as Record<string, any>;
      const remoteUrl = (options.mcpCard.remoteUrl ?? at('/mcp')).replace('{{port}}', String(port));
      const versions: string[] = options.mcpCard.supportedProtocolVersions ?? base.supportedProtocolVersions;
      res.setHeader('content-type', 'application/mcp-server-card+json');
      res.end(
        JSON.stringify({
          name: base.name,
          description: base.description,
          version: base.version,
          protocolVersion: base.protocolVersion,
          supportedProtocolVersions: versions,
          remotes: [{ type: 'streamable-http', url: remoteUrl, supportedProtocolVersions: versions }],
          capabilities: base.capabilities,
        }),
      );
      return;
    }
    if (options.mcpAltPath && pathname === at(options.mcpAltPath)) {
      // The same MCP handler, reachable only at the alternate advertised path.
      req.url = at('/mcp');
      await handler(req, res);
      return;
    }
    if (options.mcpPostOnlyAtAlt && req.method === 'POST' && pathname === at('/mcp')) {
      // The default endpoint refuses POSTs: only the advertised remote can work.
      res.statusCode = 405;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'not here' }));
      return;
    }
    await handler(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  gateway = createAgentGateway({
    site: { name: 'Doctor Fixture', url: origin, description: 'A fixture site for AgentGate Doctor.' },
    ...(options.basePath ? { basePath: options.basePath } : {}),
    auth: { keys: [{ key, name: 'fixture', scopes: ['orders:read'] }], required: options.requireMcpAuth ?? false },
    mcp: {
      ...(options.mcpServerInfo ? { serverInfo: options.mcpServerInfo } : {}),
      tools: [
        {
          name: 'list_orders',
          title: 'List orders',
          description: 'List the orders visible to the caller (read-only).',
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: { type: 'object' },
          public: true,
          handler: async () => {
            counters.toolCalls += 1;
            return { content: [{ type: 'text' as const, text: 'order-1: kettle; order-2: pan' }] };
          },
        },
        {
          name: 'admin_orders',
          description: 'Every order, including refunds (needs orders:read).',
          inputSchema: { type: 'object' },
          scopes: ['orders:read'],
          handler: async () => {
            counters.toolCalls += 1;
            return { content: [{ type: 'text' as const, text: 'admin view' }] };
          },
        },
      ],
    },
    a2a: { skills: [{ id: 'orders', name: 'Orders', description: 'Answer questions about orders.' }] },
    guides: options.guides === false ? undefined : { agents: true, agentsMarkdown: true, llmsTxt: true, facts: [{ title: 'Data', body: 'Orders are in memory and reset on restart.' }] },
    ...(options.surfaces
      ? { surfaces: { llmsTxt: true, aiCatalog: true, a2a: true, mcp: true, ...options.surfaces } }
      : {}),
  } as Parameters<typeof createAgentGateway>[0]);
  handler = nodeHandler(gateway);

  const homepage = (): { html: string; headers: Record<string, string> } => {
    // Only advertise what this configuration actually serves.
    const surfaces = gateway.options.surfaces;
    const guides = gateway.options.guides;
    const rows = ([
      ['Agent guide', at('/agents'), guides?.agents, false],
      ['Agent guide (Markdown)', at('/agents.md'), guides?.agentsMarkdown, false],
      ['llms.txt', at('/llms.txt'), surfaces.llmsTxt, false],
      ['AI Catalog', at('/.well-known/ai-catalog.json'), surfaces.aiCatalog, false],
      ['MCP server', at('/mcp'), surfaces.mcp, true],
      ['MCP tool card', at('/.well-known/mcp-server-card.json'), surfaces.mcp, true],
      ['A2A agent card', at('/.well-known/agent-card.json'), surfaces.a2a, false],
    ] as const).filter(([, , enabled]) => enabled);
    // 'off' is the site before the SDK helpers existed - nothing is advertised,
    // even though the surfaces answer. 'helpers' uses the shipped helpers
    // (Link header + <head> tags + notice); 'manual' hand-writes the anchors.
    // mcpHomepageLink: false hides only the MCP rows; the catalog still advertises them.
    const mode = options.homepageMode ?? (options.discoveryHelpers === false ? 'off' : 'manual');
    const destinations = mode === 'off'
      ? []
      : rows.filter(([, , , isMcp]) => !(isMcp && options.mcpHomepageLink === false)).map(([label, href]) => [label, href] as const);
    const anchors = destinations.map(([label, href]) => `<li><a href="${href}">${label}</a></li>`).join('\n');
    let head = '';
    let body = '';
    const headers: Record<string, string> = {};
    if (mode === 'helpers') {
      Object.assign(headers, agentDiscoveryHeaders(gateway));
      head = agentHeadTags(gateway);
      body = agentNotice(gateway);
    } else if (mode === 'manual') {
      head = options.metadataOnly
        ? destinations.map(([, href]) => `<link rel="alternate" href="${href}">`).join('\n')
        : '';
      body = options.metadataOnly ? '' : `<ul>\n${anchors}\n</ul>`;
    }
    if (options.frontDoor) {
      const page = { markdownUrl: at('/') };
      head = agentHeadTags(gateway, { page });
      Object.assign(headers, agentDiscoveryHeaders(gateway, { page }));
    }
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Doctor Fixture</title>
${head}
</head>
<body>
<h1>Doctor Fixture</h1>
<p>This site exposes agent tools.</p>
${body}
<!-- Host-managed browser registration: the host decides to load this, not the SDK helpers. -->
<script src="${at('/webmcp.js')}"></script>
</body>
</html>`;
    return { html, headers };
  };

  return {
    url: `${origin}${gateway.options.basePath || '/'}`,
    origin,
    gateway,
    key,
    get toolCalls() {
      return counters.toolCalls;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
