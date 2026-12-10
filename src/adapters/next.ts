import type { AgentGateway } from '../gateway.ts';

export interface NextRouteHandlers {
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
  DELETE: (req: Request) => Promise<Response>;
  OPTIONS: (req: Request) => Promise<Response>;
}

/**
 * Next.js App Router handlers. In a catch-all route file:
 *
 *   import { nextHandlers } from 'agentgate';
 *   const handlers = nextHandlers(gateway);
 *   export const GET = handlers.GET; // ...and POST, DELETE, OPTIONS
 */
export function nextHandlers(gateway: AgentGateway): NextRouteHandlers {
  const handle = (req: Request) => gateway.handle(req);
  return { GET: handle, POST: handle, DELETE: handle, OPTIONS: handle };
}
