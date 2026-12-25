import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentGateway } from '../gateway.ts';
import { nodeHandler, type NodeAdapterOptions } from './node.ts';

export type NextFunction = (err?: unknown) => void;

/**
 * Express/Connect middleware: `app.use('/agents', expressMiddleware(gateway))`.
 * The gateway's own paths still decide routing, so mount at the root unless
 * every surface lives under a prefix.
 */
export function expressMiddleware(gateway: AgentGateway, options: NodeAdapterOptions = {}) {
  const handle = nodeHandler(gateway, options);
  return async (req: IncomingMessage, res: ServerResponse, next?: NextFunction): Promise<void> => {
    // Only gateway paths are ours: everything else belongs to the host app,
    // and answering it here would 404 every route registered after us.
    if (!gateway.matchesPath((req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/')) {
      if (next) next();
      else {
        res.statusCode = 404;
        res.end();
      }
      return;
    }
    await handle(req, res, next);
  };
}
