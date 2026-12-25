/**
 * The merchant console demo server: AgentGate routes (/mcp, /llms.txt,
 * /health, ...) are served by the gateway; every other path is the console.
 */
import { createServer } from 'node:http';

import { nodeHandler, toWebRequest, writeWebResponse } from '../../sdks/typescript/src/adapters/node.ts';
import { createConsoleApp, type ConsoleApp } from './console.ts';

const GATEWAY_PREFIXES = ['/mcp', '/llms.txt', '/health', '/agent', '/approvals', '/.well-known'];

export const startConsole = async (options: { port?: number; host?: string } = {}) => {
  let app: ConsoleApp | undefined;
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!app) {
          res.statusCode = 503;
          res.end('starting');
          return;
        }
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (GATEWAY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
          await nodeHandler(app.console.gateway)(req, res);
          return;
        }
        const request = await toWebRequest(req);
        const response = await app.handle(request);
        await writeWebResponse(response, res);
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 3400, options.host ?? '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 3400);
  const url = `http://${options.host ?? '127.0.0.1'}:${port}`;
  app = createConsoleApp({ origin: url });
  return { server, app, url };
};

if (process.argv[1]?.endsWith('server.ts')) {
  const { url } = await startConsole();
  console.log(`Merchant console on ${url} (Ctrl+C to stop)`);
}
