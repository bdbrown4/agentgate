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
 *   import { gateway } from '@/agentgate';
 *   export const { GET, POST, DELETE, OPTIONS } = gateway.next();
 */
export function nextHandlers(gateway: AgentGateway): NextRouteHandlers {
  const handle = (req: Request) => gateway.handle(req);
  return { GET: handle, POST: handle, DELETE: handle, OPTIONS: handle };
}
