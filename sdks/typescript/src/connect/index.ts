import { parseArgs } from 'node:util';
import { isIP } from 'node:net';
import type { startServer } from '../cli.ts';
import { agentDiscoveryHeaders, agentHeadTags } from '../discovery.ts';
import { buildPublicDescription, guideMarkdown, prefersMarkdown, renderAgentsMarkdown, renderAgentsPage } from '../surfaces/guides.ts';
import { createFederatedGateway, planFederation, type FederatedMcp, type FederatedA2A } from '../federation/index.ts';
import type { GatewayOptions } from '../types.ts';
import type { McpTool } from '../surfaces/mcp.ts';
import { access, address, adjacent, array, ConnectError, credentials, object, policies, positive,
  readConfig, requireValue, scopes, source, sourceFields, text } from './config.ts';
import { apiTools } from './openapi.ts';

export async function connectPlan(path: string, env = process.env, offline = false) {
  const root = object(await readConfig(path), 'configuration',
    ['version', 'site', 'clients', 'rateLimit', 'instructions', 'mcp', 'a2a', 'openapi']);
  requireValue(root.version === 1, 'Expected Connect configuration version 1');
  const site = object(root.site, 'site', ['url', 'name', 'description']);
  const url = address(site.url, true);
  const credential = credentials(env, offline);
  const names = new Set<string>();
  const keys = array(root.clients, 'clients').map(entry => {
    const client = object(entry, 'client', ['name', 'keyEnv', 'scopes']);
    const name = text(client.name, 'client name');
    requireValue(!names.has(name), 'Duplicate client name');
    names.add(name);
    return { name, key: credential(client.keyEnv), scopes: scopes(client.scopes) };
  });
  const limit = root.rateLimit === undefined ? {} : object(root.rateLimit, 'rateLimit', ['max', 'windowMs', 'trustProxy']);
  requireValue(limit.trustProxy === undefined || typeof limit.trustProxy === 'boolean', 'Expected rateLimit.trustProxy to be a boolean');
  const mcp: FederatedMcp[] = [];
  const a2a: FederatedA2A[] = [];
  const tools: McpTool[] = [];
  const seen = new Set<string>();
  for (const entry of array(root.mcp, 'mcp')) {
    const config = object(typeof entry === 'string' ? await adjacent(path, entry) : entry, 'MCP source',
      [...sourceFields, 'tools', 'protocolVersion']);
    const revision = config.protocolVersion;
    requireValue(revision === undefined || revision === '2025-11-25' || revision === '2026-07-28',
      'Unsupported MCP revision');
    mcp.push({ ...source(config, credential, seen), tools: policies(config.tools, keys), protocolVersion: revision });
  }
  for (const entry of array(root.a2a, 'a2a')) {
    const config = object(entry, 'A2A source', [...sourceFields, 'cardUrl', 'skills', 'version', 'public', 'scopes']);
    const upstream = source(config, credential, seen);
    const revision = config.version;
    requireValue(revision === undefined || revision === '0.3' || revision === '1.0', 'Unsupported A2A revision');
    const skills = array(config.skills, 'skills').map(value => text(value, 'skill'));
    requireValue(skills.length && new Set(skills).size === skills.length, 'Select unique A2A skills');
    const cardUrl = config.cardUrl === undefined ? undefined : text(config.cardUrl, 'card path', 512);
    requireValue(!cardUrl || /^\/(?!\/)[a-zA-Z0-9._/-]+$/.test(cardUrl), 'Use a same-origin A2A card path');
    a2a.push({ ...upstream, ...access(config, keys), skills, version: revision, cardUrl });
  }
  for (const entry of array(root.openapi, 'openapi')) {
    const config = object(entry, 'OpenAPI source', [...sourceFields, 'document', 'operations']);
    tools.push(...apiTools(await adjacent(path, config.document), source(config, credential, seen),
      policies(config.operations, keys)));
  }
  requireValue(seen.size > 0, 'Configure at least one source');
  const options: GatewayOptions = {
    site: { url: url.origin, name: text(site.name, 'site name'),
      description: site.description === undefined ? undefined : text(site.description, 'site description', 1024) },
    auth: { keys },
    guides: { agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true },
    rateLimit: {
      trustProxy: limit.trustProxy === true,
      max: limit.max === undefined ? 120 : positive(limit.max, 'rateLimit.max', 1000000),
      windowMs: limit.windowMs === undefined ? 60000 : positive(limit.windowMs, 'rateLimit.windowMs', 86400000),
    },
    mcp: { tools, instructions: root.instructions === undefined ? undefined : text(root.instructions, 'instructions', 4096) },
    surfaces: { mcp: !!(mcp.length || tools.length), a2a: !!a2a.length },
    webMcp: { credentials: 'omit' },
  };
  const federation = { mcp, a2a };
  planFederation(options, federation, { deployment: 'connect' });
  return { options, federation, port: Number(url.port || 3000) };
}

export async function connectGateway(plan: Awaited<ReturnType<typeof connectPlan>>) {
  const gateway = await createFederatedGateway(plan.options, plan.federation);
  return installHome(gateway);
}

/** The CLI only installs this on a fresh gateway. Application owners keep control of /. */
export function installHome(gateway: import('../gateway.ts').AgentGateway) {
  const links = { absolute: true, page: { markdownUrl: '/agents.md' } };
  const head = agentHeadTags(gateway, links) +
    (gateway.options.surfaces.mcp ? '\n<script defer src="/webmcp.js"></script>' : '');
  const destinations = [
    '<a href="/agents">Agent guide</a>',
    ...(gateway.options.surfaces.mcp ? [
      '<a href="/mcp">MCP endpoint</a>',
      '<a href="/mcp/server-card">MCP connection card</a>',
      '<a href="/.well-known/mcp-server-card.json">MCP tool card</a>',
    ] : []),
    ...(gateway.options.surfaces.a2a ? ['<a href="/.well-known/agent-card.json">A2A agent card</a>'] : []),
  ];
  gateway.document('/', request => {
    const description = buildPublicDescription(gateway);
    const response = prefersMarkdown(request.headers.get('accept'))
      ? guideMarkdown(renderAgentsMarkdown(description), true, true)
      : new Response(renderAgentsPage(description)
        .replace('</head>', () => head + '\n</head>')
        .replace('<footer>', () => '<footer>' + destinations.join(' · ') + ' · '),
      { headers: { 'content-type': 'text/html; charset=utf-8' } });
    const headers = agentDiscoveryHeaders(gateway, links);
    if (headers.link) response.headers.set('link', headers.link);
    if (headers.vary) response.headers.set('vary', headers.vary);
    return response;
  });
  return gateway;
}

const help = `Usage: agentgate connect <config.json> [--validate | --check] [--host IP] [--port N]
  --validate   Check local declarations without reading credentials or contacting peers.
  --check      Load credentials and discover MCP tools and A2A cards. No business calls.
  --host       Bind address (default 127.0.0.1).
  --port       Listen port (default site port or 3000).
`;

export async function runConnect(argv: string[], start: typeof startServer): Promise<number> {
  try {
    let args;
    try {
      args = parseArgs({ args: argv, allowPositionals: true, options: {
        check: { type: 'boolean' }, validate: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        host: { type: 'string' }, port: { type: 'string' },
      } });
    } catch { throw new ConnectError(help); }
    const { values, positionals } = args;
    if (values.help) { process.stdout.write(help); return 0; }
    requireValue(positionals.length === 1 && !(values.check && values.validate), help);
    const host = values.host ?? '127.0.0.1';
    requireValue(isIP(host), 'Expected an IP address for --host');
    const plan = await connectPlan(positionals[0], process.env, values.validate);
    const port = values.port === undefined ? plan.port : positive(Number(values.port), 'port', 65535);
    if (values.validate) {
      process.stdout.write('Connect configuration valid. Credentials and upstreams were not checked.\n');
      return 0;
    }
    const gateway = await connectGateway(plan);
    if (values.check) {
      process.stdout.write('Connect discovery passed. No business tools or API operations called.\n');
      return 0;
    }
    const { server } = await start(gateway, { host, port });
    process.stdout.write('AgentGate Connect listening on ' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port + '\n');
    const close = () => { gateway.mcpRuntime?.closeAll(); server.close(); };
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    await new Promise<void>(done => server.once('close', done));
    process.off('SIGTERM', close);
    process.off('SIGINT', close);
    return 0;
  } catch (error) {
    const message = error instanceof ConnectError ? error.message :
      'Startup failed. Check the selected contracts, service credentials, addresses and listen port.';
    process.stderr.write('agentgate connect: ' + message + '\n');
    return 1;
  }
}
