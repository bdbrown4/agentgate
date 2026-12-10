import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentGateway } from '../gateway.ts';
import { toWebRequest, writeWebResponse } from './node.ts';

export type NextFunction = (err?: unknown) => void;

/**
 * Express/Connect middleware: `app.use('/agents', expressMiddleware(gateway))`.
 * The gateway's own paths still decide routing, so mount at the root unless
 * every surface lives under a prefix.
 */
export function expressMiddleware(gateway: AgentGateway) {
  return async (req: IncomingMessage, res: ServerResponse, next?: NextFunction): Promise<void> => {
    try {
      const response = await gateway.handle(await toWebRequest(req));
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
