/** The optional, inert starter format shared by all five CLIs. */
import { mkdir, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkGateway, guidedInit, simulateGateway, startServer, type GuidedAnswers } from './cli.ts';
import { address, array, object, readConfig, requireValue, text } from './connect/config.ts';
import { installHome } from './connect/index.ts';
import { createAgentGateway } from './gateway.ts';
import type { McpTool } from './surfaces/mcp.ts';

const filename = 'agentgate.config.json';
const help = 'agentgate init|check|serve|simulate --portable [dir]  (init: --guided, serve: --host IP --port N)';
const sample = [
  { id: 'kettle-01', name: 'Stainless kettle', price: 34 },
  { id: 'pan-12', name: '12-inch skillet', price: 49 },
];

function validate(raw: unknown) {
  const o = object(raw, 'starter', ['version', 'site', 'auth', 'starterTool', 'a2aSkill', 'catalog']);
  requireValue(o.version === 1 && typeof o.a2aSkill === 'boolean' &&
    (o.auth === 'public' || o.auth === 'required' || o.auth === 'if-set') &&
    (o.starterTool === 'catalog' || o.starterTool === 'echo' || o.starterTool === 'none'), 'Invalid starter options');
  const site = object(o.site, 'site', ['name', 'url', 'description']);
  const name = text(site.name, 'name'), url = address(site.url, true).origin;
  const description = site.description === undefined || site.description === '' ? '' : text(site.description, 'description', 1024);
  const ids = new Set<string>();
  requireValue(Array.isArray(o.catalog), 'Missing catalog');
  const catalog = array(o.catalog, 'catalog').map(value => {
    const row = object(value, 'product', ['id', 'name', 'price']);
    const id = text(row.id, 'id');
    requireValue(!ids.has(id) && typeof row.price === 'number' && Number.isSafeInteger(row.price)
      && row.price >= 0 && row.price <= 1_000_000_000, 'Invalid product');
    ids.add(id);
    return { id, name: text(row.name, 'product name'), price: row.price };
  });
  return { site: { name, url, description }, catalog, auth: o.auth, tool: o.starterTool, skill: o.a2aSkill };
}

/** Create once. Environment credentials stay entirely outside the starter file. */
export async function writeStarter(target: string, answers?: GuidedAnswers): Promise<number> {
  const site = answers ? { name: answers.name, url: answers.url, description: answers.description }
    : { name: 'My Company', url: 'https://example.com', description: 'What we do, in one line.' };
  const starterTool = answers?.starterTool ?? 'catalog';
  const config = { version: 1, site, auth: !answers ? 'if-set' : answers.requireKey ? 'required' : 'public',
    starterTool, a2aSkill: answers?.a2aSkill ?? false, catalog: starterTool === 'catalog' ? sample : [] };
  validate(config);
  const path = join(target, filename);
  await mkdir(target, { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  process.stdout.write(`Created ${path}\n${config.auth === 'required' ? 'Set AGENT_API_KEY before running check.\n' : ''}Run agentgate check --portable in that directory.\n`);
  return 0;
}

async function load(target: string) {
  const { site, catalog, auth, tool, skill } = validate(await readConfig(join(target, filename)));
  const key = auth === 'public' ? undefined : process.env.AGENT_API_KEY;
  requireValue(!(auth === 'required' || key) || !!key?.trim(), 'Set AGENT_API_KEY');
  const scopes = auth === 'required' ? ['starter:read'] : [];
  const tools: McpTool[] = [];
  if (tool !== 'none') {
    const search = tool === 'catalog';
    const field = search ? 'query' : 'text';
    tools.push({
      name: search ? 'search_products' : 'echo',
      ...(scopes.length ? { scopes } : { public: true }),
      description: search ? 'Search the product catalog (read-only).' : 'Return the text it was given.',
      inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
      handler(args: Record<string, unknown>) {
        const value = String(args[field]);
        const result = search ? catalog.filter(p => p.name.toLowerCase().includes(value.toLowerCase()))
          .map(p => `${p.id}: ${p.name} - $${p.price}`).join('\n') || 'No products match.' : value;
        return { content: [{ type: 'text' as const, text: result }] };
      },
    });
  }
  return installHome(createAgentGateway({
    site, auth: { required: !!key, keys: key ? [{ name: 'default', key, scopes }] : [] },
    mcp: { tools }, guides: { agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true },
    webMcp: { credentials: 'omit' },
    a2a: {
      skills: skill ? [{ id: 'main', name: site.name, description: site.description || 'Answer questions about the site.' }] : [],
      onMessage: async () => ({ kind: 'message', messageId: crypto.randomUUID(), role: 'agent',
        parts: [{ kind: 'text', text: 'Thanks for the message.' }] }),
    },
  }));
}

/** Explicit --portable never imports a TypeScript or JavaScript file, even if present. */
export async function runPortable(command: string, argv: string[]): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      portable: { type: 'boolean' }, guided: { type: 'boolean', short: 'g' }, help: { type: 'boolean', short: 'h' },
      port: { type: 'string' }, host: { type: 'string' },
    } });
    if (values.help) { process.stdout.write(help + '\n'); return 0; }
    requireValue(values.portable && positionals.length <= 1 && (!values.guided || command === 'init') &&
      (command === 'serve' || values.port === undefined && values.host === undefined), help);
    const dir = resolve(positionals[0] ?? '.');
    if (command === 'init') {
      return values.guided ? await guidedInit(dir, process.stdin, process.stdout, true) : await writeStarter(dir);
    }
    const gateway = await load(dir);
    if (command === 'simulate') {
      if (gateway.options.auth?.required) {
        process.stderr.write('Simulation is anonymous. Use a public starter for this command.\n');
        return 1;
      }
      return await simulateGateway(gateway);
    }
    const { report, problems } = checkGateway(gateway);
    process.stdout.write(report + '\n');
    if (command === 'check') {
      for (const issue of problems) process.stdout.write(issue + '\n');
      if (!problems.length) process.stdout.write('No problems found.\n');
      return problems.length ? 1 : 0;
    }
    const host = values.host ?? '127.0.0.1';
    const port = Number(values.port ?? 3000);
    requireValue(isIP(host) && !host.includes('%') && Number.isSafeInteger(port) && port > 0 && port <= 65535, help);
    const { server } = await startServer(gateway, { host, port });
    process.stdout.write(`serving at http://${isIP(host) === 6 ? '[' + host + ']' : host}:${port}\n`);
    const close = () => { gateway.mcpRuntime?.closeAll(); server.close(); };
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    await new Promise<void>(done => server.once('close', done));
    process.off('SIGTERM', close);
    process.off('SIGINT', close);
    return 0;
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException)?.code === 'EEXIST';
    process.stderr.write(exists ? 'agentgate.config.json already exists, not overwriting.\n'
      : 'Check the directory, portable declaration, AGENT_API_KEY for protected starters, and listen address.\n');
    return 1;
  }
}
