import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentGateway } from '../gateway.ts';
import { toWebRequest, writeWebResponse, type NodeAdapterOptions } from './node.ts';

export type NextFunction = (err?: unknown) => void;

/**
 * Express/Connect middleware: `app.use('/agents', expressMiddleware(gateway))`.
 * The gateway's own paths still decide routing, so mount at the root unless
 * every surface lives under a prefix.
 */
export function expressMiddleware(gateway: AgentGateway, options: NodeAdapterOptions = {}) {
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
    try {
      const response = await gateway.handle(await toWebRequest(req, options), { remoteAddress: req.socket.remoteAddress });
      await writeWebResponse(response, res);
    } catch (err) {
      if (next) next(err);
      else {
        res.statusCode = 500;
        res.end();
      }
    }
  };
}
