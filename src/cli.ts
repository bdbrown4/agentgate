import { access, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nodeHandler } from './adapters/node.ts';
import { VERSION } from './version.ts';
import { DoctorUsageError, formatDoctorReport, probeSite } from './doctor.ts';
import type { DoctorOptions, DoctorSurface } from './doctor.ts';
import type { AgentGateway } from './gateway.ts';

const HELP = `agentgate - the agent-consumer surface for your web app

Usage:
  agentgate init [dir]   Create agentgate.config.ts in dir (default: .)
  agentgate init --guided
                         Ask a few questions and write a tailored config
  agentgate check [dir]  Check the config in dir: settings, interfaces, tools
  agentgate simulate [dir]
                         Start the config on a scratch port and run a scripted
                         agent conversation against it (MCP + A2A)
  agentgate serve [dir]  Serve the config in dir over HTTP (--port, --host)
  Add --portable to init, check, simulate or serve for an agentgate.config.json
  starter shared with Python, .NET, Go and Rust. No application modules are loaded.
  agentgate connect <config.json> [--validate | --check]
                         Run a standalone gateway for MCP, A2A and OpenAPI sources
  agentgate efficiency <fixture.json|->
                         Measure a local JSON response or stdin. No tool calls.
                         [--json] [--max-bytes N]
                         Exit 0 within budget, 1 over budget, 2 invalid input
  agentgate registry export <card.json>
                         Print a remote server.json from a local connection card
  agentgate registry validate <server.json>
                         Check the local public remote profile without uploading
  agentgate doctor <url>
                         Assess MCP discovery, text-only visibility and connection readiness
                         Include negotiated homepage Markdown and optional UCP discovery with --front-door
                         (--json, --timeout <ms>, --header "name: value",
                          --front-door, --storefront, --origin <url>, --allow-cross-origin,
                          --domain-root, --registry <namespace/name>, --expect-tools a,b,
                          --disable mcp,a2a,llmsTxt,aiCatalog,guides,ucp)
                         --storefront checks products, offers, forms and checkout guidance
                         --domain-root checks discovery from the bare domain
                         --registry checks an exact name in the official MCP Registry
                         Exit: 0 ok, 1 failed checks, 2 usage or incomplete run
  agentgate doctor --stdio [--json] [--timeout <ms>] [--legacy]
                         [--env NAME] [--expect-tools a,b]
                         [--cases <file.json> --allow-tools a,b] -- <command> [args...]
                         Start a trusted local MCP process and inspect its tools.
                         Runs code with your account permissions. No calls by default.
                         Both case flags authorize real calls with possible side effects.
                         Use --legacy to skip the server/discover probe.
  agentgate baseline capture <url> --profile NAME --out FILE
                         Save a new private candidate from Doctor's MCP listing
                         With --header-env NAME, pin --endpoint URL on capture
  agentgate baseline compare <url> --profile NAME --against FILE
                         Compare the same caller with a reviewed baseline
                         Both accept --json, --timeout MS and --header-env NAME
                         Exit 0 pass, 1 review or blocked, 2 inconclusive or usage
  agentgate governance summary <report.json>
                         Summarize a private policy report offline
  agentgate governance diff <approved.json> <candidate.json>
                         Compare host policies offline, without loading app code
  agentgate operations-migrate --store sqlite|redis|postgres --to op|legacy
                         Move the operations journal across the 2.0.1 cutover
                         (dry run unless --apply; see docs/operations.md)
  agentgate --help       Show this help
  agentgate --version    Show the installed version

Then mount the gateway in your app:

  Express:  app.use(expressMiddleware(gateway))
  Next.js:  export const { GET, POST, OPTIONS, DELETE } = nextHandlers(gateway)
  node:http createServer(nodeHandler(gateway))
`;

const TEMPLATE = `import { createAgentGateway } from '@bdbrown4/agentgate';

// A tiny catalog the starter tool reads. Replace it with your own data.
const catalog = [
  { id: 'kettle-01', name: 'Stainless kettle', price: 34 },
  { id: 'pan-12', name: '12-inch skillet', price: 49 },
];

// Every surface is on by default: llms.txt, ai-catalog.json, A2A and MCP.
export const gateway = createAgentGateway({
  site: {
    name: 'My Company',
    url: 'https://example.com',
    description: 'What we do, in one line.',
  },

  access: { requireExplicitPolicy: true },
  // This sample catalog is public. Set AGENT_API_KEY to require an API key
  // on the protocol endpoints, or use init --guided for a scoped starter.
  auth: {
    required: Boolean(process.env.AGENT_API_KEY),
    keys: process.env.AGENT_API_KEY ? [{ key: process.env.AGENT_API_KEY, name: 'default', scopes: [] }] : [],
  },

  // Tools agents can call over MCP (and WebMCP in the browser).
  mcp: {
    tools: [
      {
        name: 'search_products',
        public: true,
        description: 'Search the product catalog (read-only).',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        handler: async ({ query }: { query: string }) => {
          const q = String(query ?? '').toLowerCase();
          const hits = catalog.filter((p) => p.name.toLowerCase().includes(q));
          return {
            content: [{ type: 'text', text: hits.length ? hits.map((p) => \`\${p.id}: \${p.name} - $\${p.price}\`).join('\\n') : 'No products match.' }],
          };
        },
      },
    ],
  },

  // Skills an agent can delegate to over A2A.
  a2a: {
    skills: [
      // { id: 'catalog', name: 'Catalog', description: 'Answer questions about our products.', tags: ['catalog'] },
    ],
    onMessage: async (message) => ({
      kind: 'message',
      messageId: crypto.randomUUID(),
      role: 'agent',
      parts: [{ kind: 'text', text: 'Thanks for the message.' }],
    }),
  },
});
`;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface GuidedAnswers {
  name: string;
  url: string;
  description: string;
  requireKey: boolean;
  starterTool: 'catalog' | 'echo' | 'none';
  a2aSkill: boolean;
}

/** A single-quoted TS string literal: quotes, backslashes and newlines survive. */
const quote = (value: string) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r\n|\r|\n/g, '\\n')}'`;

/** Render an agentgate.config.ts tailored to the guided-setup answers. */
export function renderGuidedConfig(a: GuidedAnswers): string {
  const policy = a.requireKey ? "scopes: ['starter:read']" : 'public: true';
  const tools = a.starterTool === 'catalog'
    ? `
  mcp: {
    tools: [
      {
        name: 'search_products',
        ${policy},
        description: 'Search the product catalog (read-only).',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        handler: async ({ query }: { query: string }) => {
          const hits = catalog.filter((p) => p.name.toLowerCase().includes(String(query ?? '').toLowerCase()));
          return { content: [{ type: 'text', text: hits.length ? hits.map((p) => \`\${p.id}: \${p.name} - $\${p.price}\`).join('\\n') : 'No products match.' }] };
        },
      },
    ],
  },`
    : a.starterTool === 'echo'
      ? `
  mcp: {
    tools: [
      {
        name: 'echo',
        ${policy},
        description: 'Return the text it was given.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        handler: ({ text }: { text: string }) => ({ content: [{ type: 'text', text: String(text ?? '') }] }),
      },
    ],
  },`
      : '';
  const a2a = a.a2aSkill
    ? `
  a2a: {
    skills: [{ id: 'main', name: ${quote(a.name)}, description: ${quote(a.description || 'Answer questions about the site.')} }],
    onMessage: async (message) => ({
      kind: 'message',
      messageId: crypto.randomUUID(),
      role: 'agent',
      parts: [{ kind: 'text', text: 'Thanks for the message.' }],
    }),
  },`
    : '';
  const keySetup = a.requireKey ? `
const apiKey = process.env.AGENT_API_KEY;
if (!apiKey?.trim()) throw new Error('Set AGENT_API_KEY to run this protected gateway.');
` : '';
  return `import { createAgentGateway } from '@bdbrown4/agentgate';
${keySetup}${a.starterTool === 'catalog' ? `
// A tiny catalog the starter tool reads. Replace it with your own data.
const catalog = [
  { id: 'kettle-01', name: 'Stainless kettle', price: 34 },
  { id: 'pan-12', name: '12-inch skillet', price: 49 },
];
` : ''}
export const gateway = createAgentGateway({
  site: {
    name: ${quote(a.name)},
    url: ${quote(a.url)},
    ${a.description ? `description: ${quote(a.description)},` : '// description: what you do, in one line'}
  },

  access: { requireExplicitPolicy: true },
  auth: {
    ${a.requireKey
    ? `required: true,
    keys: [{ key: apiKey, name: 'default', scopes: ['starter:read'] }],`
    : `required: false,
    keys: [],`}
  },${tools}${a2a}
});
`;
}

/**
 * Guided setup: ask a handful of questions (works interactively or from a
 * piped stdin) and write a config tailored to the answers.
 */
export async function guidedInit(target: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout,
  portable = false): Promise<number> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input, output, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (question: string, fallback: string): Promise<string> => {
    output.write(`${question}${fallback ? ` (${fallback})` : ''}: `);
    const next = await lines.next();
    const answer = next.done ? '' : String(next.value).trim();
    return answer || fallback;
  };
  try {
    const name = await ask('What is your site or product called?', 'My Company');
    const url = await ask('What is its public URL?', 'https://example.com');
    const description = await ask('One line describing what agents can do here (optional)', '');
    const requireKey = /^y/i.test(await ask('Require an API key for MCP and A2A? (y/n)', 'y'));
    const tool = (await ask('Starter tool: catalog search, echo, or none? (catalog/echo/none)', 'catalog')).toLowerCase();
    const starterTool = tool.startsWith('e') ? 'echo' : tool.startsWith('n') ? 'none' : 'catalog';
    const a2aSkill = /^y/i.test(await ask('Also expose an A2A skill? (y/n)', 'n'));
    const answers: GuidedAnswers = { name, url, description, requireKey, starterTool, a2aSkill };
    if (portable) {
      const { writeStarter } = await import('./starter.ts');
      return writeStarter(target, answers);
    }
    const configPath = join(target, 'agentgate.config.ts');
    await mkdir(target, { recursive: true });
    // Exclusive create: two guided runs racing on the same directory must
    // not silently overwrite each other's answers - the loser is told.
    try {
      await writeFile(configPath, renderGuidedConfig(answers), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        process.stderr.write(`agentgate: ${configPath} already exists, not overwriting.\n`);
        return 1;
      }
      throw error;
    }
    output.write(`\nCreated ${configPath}\n  site        ${name} (${url})\n  starter     ${starterTool}${a2aSkill ? ' + A2A skill' : ''}\n  auth        ${requireKey ? 'Set AGENT_API_KEY in your environment before running check.' : 'public tools only'}\n\nNext:\n  npm install @bdbrown4/agentgate\n  npx agentgate check\n  npx agentgate serve      # http://127.0.0.1:3000\n`);
    return 0;
  } finally {
    rl.close();
  }
}

/**
 * Inspect a loaded gateway without printing credentials. Migration warnings
 * are advisory. Only configuration problems fail `agentgate check`.
 */
export function checkGateway(gateway: Pick<AgentGateway, 'options' | 'registry'>) {
  const { site, surfaces, auth, approvals, access } = gateway.options;
  const keys = auth?.keys ?? [];
  const tools = gateway.registry.tools.list();
  const compatibility = access?.requireExplicitPolicy === false;
  const undeclared = tools.filter(tool => tool.public !== true && !tool.scopes?.length);
  const sources = [
    keys.length && `${keys.length} API key(s): ${keys.map(key => key.name ?? 'unnamed').join(', ')}`,
    auth?.oauth && 'OAuth',
    auth?.verify && 'custom verifier',
    auth?.authenticators?.length && `${auth.authenticators.length} authenticator(s)`,
  ].filter(Boolean);
  const interfaces = [
    surfaces.mcp ? 'mcp' : null,
    surfaces.a2a ? 'a2a' : null,
    surfaces.llmsTxt ? 'llms.txt' : null,
    surfaces.aiCatalog ? 'ai-catalog' : null,
    approvals ? 'approvals' : null,
    auth?.oauth ? 'oauth' : null,
  ].filter(Boolean);

  const lines = [
    `site        ${site.name ?? '(unnamed)'} (${site.url ?? '(no url)'})`,
    `interfaces  ${interfaces.join(', ') || 'none'}`,
    `auth        ${sources.join(', ') || 'no identity source'}`,
    `access      ${compatibility ? 'v2 compatibility (requireExplicitPolicy: false)' : 'explicit tool policies'}`,
    `tools       ${tools.length ? tools.map(t => `${t.name} (${t.scopes?.length ? `scopes: ${t.scopes.join(', ')}` : t.public === true ? 'public' : 'undeclared'})`).join(', ') : 'none'}`,
  ];

  const problems: string[] = [];
  if (!site.url || /^https?:\/\/(www\.)?example\.com\/?$/.test(site.url)) problems.push('site.url is missing or the placeholder https://example.com - set your real public URL');
  if (!site.name || site.name === 'My Company') problems.push('site.name is still the placeholder - name your business');
  if (auth?.required && !sources.length) problems.push('auth.required needs an identity source');
  if (!tools.length) problems.push('no MCP tools are registered - agents have nothing to call');

  const warnings: string[] = [];
  if (undeclared.length) {
    const names = undeclared.map(tool => tool.name).join(', ');
    const advice = `Missing access policy for ${names}. Declare public: true for open tools or set scopes for protected tools.`;
    if (compatibility) warnings.push(advice);
    else problems.push(advice);
  }
  if (compatibility) warnings.push('Remove access.requireExplicitPolicy: false after declaring every tool policy.');
  for (const message of warnings) lines.push(`warning     ${message}`);
  return { report: lines.join('\n'), problems, warnings };
}

/** Start an HTTP server for a gateway. Returns the listening server and its base URL. */
export async function startServer(gateway: AgentGateway, options: { port?: number; host?: string } = {}): Promise<{ server: Server; url: string }> {
  const handler = nodeHandler(gateway);
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen(options.port ?? 3000, options.host ?? '127.0.0.1', () => ready());
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : (options.port ?? 3000);
  return { server, url: `http://${options.host ?? '127.0.0.1'}:${port}` };
}

/**
 * Guided setup's last step: bring the config up on an ephemeral port and run a
 * scripted agent conversation against it (MCP initialize, tools/list, one call
 * per tool, A2A card + message), so a developer sees the real surfaces answer
 * before writing a line of client code.
 */
export async function simulate(target: string, output: NodeJS.WritableStream = process.stdout): Promise<number> {
  const configPath = join(target, 'agentgate.config.ts');
  if (!(await exists(configPath))) {
    process.stderr.write(`agentgate: no agentgate.config.ts in ${target}. Run "agentgate init ${target}" first.\n`);
    return 1;
  }
  let gateway: AgentGateway;
  try {
    const mod = await import(pathToFileURL(configPath).href);
    gateway = mod.gateway ?? mod.default;
  } catch (error) {
    process.stderr.write(`agentgate: could not load ${configPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (!gateway || typeof gateway.handle !== 'function') {
    process.stderr.write('agentgate: the config must export a gateway made by createAgentGateway.\n');
    return 1;
  }
  return simulateGateway(gateway, output);
}

export async function simulateGateway(gateway: AgentGateway, output: NodeJS.WritableStream = process.stdout): Promise<number> {
  const { server, url } = await startServer(gateway, { port: 0 });
  const base = `${url}${gateway.options.basePath}`;
  const write = (line: string) => output.write(`${line}\n`);
  const rpc = async (path: string, body: unknown, extraHeaders: Record<string, string> = {}): Promise<any> => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders }, body: JSON.stringify(body) });
    const text = await res.text();
    const data = text.startsWith('event:') || text.startsWith('data:')
      ? JSON.parse(text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? '{}')
      : JSON.parse(text);
    return { status: res.status, data };
  };
  let failures = 0;
  const step = (ok: boolean, label: string, detail = '') => {
    write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` - ${detail}` : ''}`);
    if (!ok) failures += 1;
  };
  try {
    write(`simulating ${base}`);
    const init = await rpc('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agentgate simulate', version: VERSION } } });
    step(init.status === 200 && !init.data.error, 'MCP initialize', init.data.result?.serverInfo?.name ?? init.data.error?.message);
    const list = await rpc('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools: any[] = list.data.result?.tools ?? [];
    step(tools.length > 0, 'MCP tools/list', `${tools.length} tool(s): ${tools.map((t) => t.name).join(', ') || 'none'}`);
    for (const tool of tools) {
      const args: Record<string, unknown> = {};
      for (const key of tool.inputSchema?.required ?? []) {
        const type = tool.inputSchema?.properties?.[key]?.type;
        args[key] = type === 'number' || type === 'integer' ? 1 : type === 'boolean' ? true : 'example';
      }
      const call = await rpc('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool.name, arguments: args } });
      const text: string = call.data.result?.content?.[0]?.text ?? call.data.error?.message ?? '';
      // A refusal for a scoped tool is a correct answer for an anonymous simulator.
      const refused = call.data.result?.isError && /scope|Forbidden|unauthorized/i.test(text);
      step(!call.data.error && (!call.data.result?.isError || refused), `MCP tools/call ${tool.name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ''}`, `${refused ? 'refused anonymously (expected): ' : ''}${text.slice(0, 90)}`);
    }
    const card = await fetch(`${base}/.well-known/agent-card.json`).then((res) => res.json()) as any;
    step(Boolean(card.name && (card.protocolVersion || card.supportedInterfaces)), 'A2A agent card', `${card.name} (${card.protocolVersion ?? card.supportedInterfaces?.[0]?.protocolVersion})`);
    const modern = await rpc('/mcp', {
      jsonrpc: '2.0', id: 5, method: 'server/discover',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' });
    step(modern.status === 200 && !modern.data.error, 'MCP 2026-07-28 server/discover', (modern.data.result?.supportedVersions ?? []).join(', ') || modern.data.error?.message);
    const a2a = await rpc('/a2a', { jsonrpc: '2.0', id: 4, method: 'message/send', params: { message: { kind: 'message', messageId: crypto.randomUUID(), role: 'user', parts: [{ kind: 'text', text: 'Hello from agentgate simulate' }] } } });
    step(!a2a.data.error, 'A2A message/send', (a2a.data.error?.message ?? a2a.data.result?.kind ?? 'answered').toString().slice(0, 90));
    write(failures ? `\n${failures} step(s) failed. Fix the config, then run "agentgate simulate" again.` : '\nEverything answered. Next: mount the gateway in your app (agentgate --help).');
    return failures ? 1 : 0;
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

async function doctor(args: string[]): Promise<number> {
  if (args.some(arg => /^--(?:cases|allow-tools)(?:=|$)/.test(arg))) {
    process.stderr.write('Functional checks require doctor --stdio and a trusted local command.\n');
    return 2;
  }
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const headers: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== '--header') continue;
    const raw = args[index + 1] ?? '';
    const separator = raw.indexOf(':');
    if (separator <= 0) {
      process.stderr.write('agentgate doctor: --header needs "name: value"\n');
      return 2;
    }
    headers[raw.slice(0, separator).trim().toLowerCase()] = raw.slice(separator + 1).trim();
  }
  const takesValue = ['--timeout', '--header', '--expect-tools', '--disable', '--origin', '--registry'];
  const url = args.find((arg, index) => !arg.startsWith('--') && !takesValue.includes(args[index - 1]));
  const timeout = flag('timeout');
  const options: DoctorOptions = {
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(timeout !== undefined ? { timeoutMs: Number(timeout) } : {}),
    ...(args.includes('--front-door') ? { frontDoor: true } : {}),
    ...(args.includes('--storefront') ? { storefront: true } : {}),
    ...(args.includes('--domain-root') ? { domainRoot: true } : {}),
    ...(args.includes('--registry') ? { registry: flag('registry') ?? '' } : {}),
    ...(args.includes('--origin') ? { origin: flag('origin') ?? '' } : {}),
    ...(args.includes('--allow-cross-origin') ? { allowCrossOrigin: true } : {}),
    ...(flag('expect-tools') ? { expectedTools: (flag('expect-tools') ?? '').split(',').map((name) => name.trim()).filter(Boolean) } : {}),
    ...(flag('disable') ? { disabledSurfaces: (flag('disable') ?? '').split(',').map((name) => name.trim()).filter(Boolean) as DoctorSurface[] } : {}),
  };
  if (!url) {
    process.stderr.write('agentgate doctor: usage: agentgate doctor <site-url> [--json] [--timeout <ms>] [--header "name: value"] [--front-door] [--storefront] [--domain-root] [--registry <namespace/name>] [--origin <url>] [--allow-cross-origin] [--expect-tools a,b] [--disable mcp,a2a]\n');
    return 2;
  }
  try {
    const report = await probeSite(url, options);
    process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${formatDoctorReport(report)}\n`);
    return report.incomplete ? 2 : report.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof DoctorUsageError) {
      process.stderr.write(`agentgate doctor: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    process.stdout.write(`agentgate ${VERSION}\n`);
    return 0;
  }
  if (command === 'connect') {
    const { runConnect } = await import('./connect/index.ts');
    return runConnect(rest, startServer);
  }
  if (['init', 'check', 'simulate', 'serve'].includes(command) && rest.includes('--portable')) {
    const { runPortable } = await import('./starter.ts');
    return runPortable(command, rest);
  }
  if (command === 'init') {
    const target = resolve(rest.find((arg) => !arg.startsWith('--')) ?? '.');
    if (rest.includes('--guided') || rest.includes('-g')) return guidedInit(target);
    await mkdir(target, { recursive: true });
    const configPath = join(target, 'agentgate.config.ts');
    try {
      await writeFile(configPath, TEMPLATE, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      process.stderr.write(`agentgate: ${configPath} already exists, not overwriting.\n`);
      return 1;
    }
    process.stdout.write(`Created ${configPath}\n\nNext:\n  npm install @bdbrown4/agentgate\n  npx agentgate check\n  npx agentgate serve      # http://127.0.0.1:3000\n`);
    return 0;
  }
  if (command === 'simulate') {
    const target = resolve(rest.find((arg) => !arg.startsWith('--')) ?? '.');
    return simulate(target);
  }
  if (command === 'doctor') {
    if (rest[0] === '--stdio') {
      const { runStdioDoctor } = await import('./doctor-stdio.ts');
      return runStdioDoctor(rest.slice(1));
    }
    if (rest.includes('--stdio')) {
      process.stderr.write('agentgate doctor: use --stdio first and omit the site URL.\n');
      return 2;
    }
    return doctor(rest);
  }
  if (command === 'baseline') {
    const { runBaseline } = await import('./baseline-cli.ts');
    return runBaseline(rest);
  }
  if (command === 'governance') {
    const { runGovernance } = await import('./governance-cli.ts');
    return runGovernance(rest);
  }
  if (command === 'registry') {
    const { runRegistry } = await import('./registry-cli.ts');
    return runRegistry(rest);
  }
  if (command === 'efficiency') {
    const { runEfficiency } = await import('./efficiency-cli.ts');
    return runEfficiency(rest);
  }
  if (command === 'check') {
    const target = resolve(rest[0] ?? '.');
    const configPath = join(target, 'agentgate.config.ts');
    if (!(await exists(configPath))) {
      process.stderr.write(`agentgate: no agentgate.config.ts in ${target}. Run "agentgate init ${rest[0] ?? '.'}" first.\n`);
      return 1;
    }
    let gateway: any;
    try {
      const mod = await import(pathToFileURL(configPath).href);
      gateway = mod.gateway ?? mod.default;
    } catch (error) {
      process.stderr.write(`agentgate: could not load ${configPath}: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    if (!gateway || typeof gateway.handle !== 'function' || !gateway.options) {
      process.stderr.write('agentgate: the config must export a gateway made by createAgentGateway (export const gateway = ...).\n');
      return 1;
    }
    const { report, problems, warnings } = checkGateway(gateway);
    process.stdout.write(`${report}\n`);
    if (problems.length) {
      process.stdout.write(`\nproblems\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
      process.stdout.write('\nnext: edit agentgate.config.ts, then run "agentgate check" again.\n');
      return 1;
    }
    if (!warnings.length) process.stdout.write('\nNo problems found. Mount the gateway in your app (agentgate --help) and call a tool.\n');
    return 0;
  }
  if (command === 'serve') {
    const args = rest.filter((arg) => !arg.startsWith('--'));
    const flag = (name: string): string | undefined => {
      const i = rest.indexOf(`--${name}`);
      return i >= 0 ? rest[i + 1] : undefined;
    };
    const target = resolve(args[0] ?? '.');
    const configPath = join(target, 'agentgate.config.ts');
    if (!(await exists(configPath))) {
      process.stderr.write(`agentgate: no agentgate.config.ts in ${target}. Run "agentgate init ${args[0] ?? '.'}" first.\n`);
      return 1;
    }
    let gateway: AgentGateway;
    try {
      const mod = await import(pathToFileURL(configPath).href);
      gateway = mod.gateway ?? mod.default;
    } catch (error) {
      process.stderr.write(`agentgate: could not load ${configPath}: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    if (!gateway || typeof gateway.handle !== 'function') {
      process.stderr.write('agentgate: the config must export a gateway made by createAgentGateway (export const gateway = ...).\n');
      return 1;
    }
    const port = Number(flag('port') ?? 3000);
    const host = flag('host') ?? '127.0.0.1';
    const { server, url } = await startServer(gateway, { port, host });
    const { report } = checkGateway(gateway);
    const base = `${url}${gateway.options.basePath}`;
    process.stdout.write(`${report}\n\nserving at ${url}\n  llms.txt   ${base}/llms.txt\n  MCP        ${base}/mcp\n  A2A card   ${base}/.well-known/agent-card.json\n\nCtrl+C to stop.\n`);
    await new Promise<void>((done) => server.once('close', done));
    return 0;
  }
  if (command === 'operations-migrate') {
    const { runOperationsMigrate } = await import('./operations-migrate.ts');
    return runOperationsMigrate(rest);
  }
  process.stderr.write(`agentgate: unknown command "${command}"\n\n${HELP}`);
  return 1;
}

// Run the real CLI when this file is executed directly (node src/cli.ts ...);
// importing it (tests, the bin) only gets main().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
