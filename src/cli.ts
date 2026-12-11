import { access, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const HELP = `agentgate - the agent-consumer surface for your web app

Usage:
  agentgate init [dir]   Create agentgate.config.ts in dir (default: .)
  agentgate --help       Show this help

Then mount the gateway in your app:

  Express:  app.use(expressMiddleware(gateway))
  Next.js:  export const { GET, POST, OPTIONS, DELETE } = nextHandlers(gateway)
  node:http createServer(nodeHandler(gateway))
`;

const TEMPLATE = `import { createAgentGateway } from '@bdbrown4/agentgate';

// Every surface is on by default: llms.txt, ai-catalog.json, A2A and MCP.
export const gateway = createAgentGateway({
  site: {
    name: 'My Company',
    url: 'https://example.com',
    description: 'What we do, in one line.',
  },

  // API keys for agents. Keep real keys in the environment, never in git.
  // No fallback key on purpose: an unset AGENT_API_KEY must fail loudly, not
  // ship a well-known key with full access.
  auth: {
    required: Boolean(process.env.AGENT_API_KEY),
    keys: process.env.AGENT_API_KEY ? [{ key: process.env.AGENT_API_KEY, name: 'default', scopes: ['*'] }] : [],
  },

  // Tools agents can call over MCP (and WebMCP in the browser).
  mcp: {
    tools: [
      // {
      //   name: 'search_products',
      //   description: 'Search the product catalog.',
      //   inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      //   handler: async ({ query }) => ({ content: [{ type: 'text', text: await search(query) }] }),
      // },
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

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === 'init') {
    const target = resolve(rest[0] ?? '.');
    await mkdir(target, { recursive: true });
    const configPath = join(target, 'agentgate.config.ts');
    if (await exists(configPath)) {
      process.stderr.write(`agentgate: ${configPath} already exists, not overwriting.\n`);
      return 1;
    }
    await writeFile(configPath, TEMPLATE, 'utf8');
    process.stdout.write(`Created ${configPath}\n\nNext: npm install agentgate, then mount the gateway in your app (agentgate --help).\n`);
    return 0;
  }
  process.stderr.write(`agentgate: unknown command "${command}"\n\n${HELP}`);
  return 1;
}
