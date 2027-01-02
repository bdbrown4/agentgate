import type { AgentGateway } from '../gateway.ts';

export interface NextRouteHandlers {
  GET: (req: Request) => Promise<Response>;
  /** Optional on host-supplied adapters written before 2.2. */
  HEAD?: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
  DELETE: (req: Request) => Promise<Response>;
  OPTIONS: (req: Request) => Promise<Response>;
}

/**
 * Next.js App Router handlers. In a catch-all route file:
 *
 *   import { nextHandlers } from '@bdbrown4/agentgate/next';
 *   import { gateway } from '../../../agentgate.config';
 *   export const { GET, HEAD, POST, DELETE, OPTIONS } = nextHandlers(gateway);
 */
export function nextHandlers(gateway: AgentGateway): NextRouteHandlers & { HEAD: NextRouteHandlers['GET'] } {
  const handle = (req: Request) => gateway.handle(req);
  // Next can dispatch a HEAD request through GET when HEAD isn't exported.
  // Preserve the actual request method either way.
  return { GET: handle, HEAD: handle, POST: handle, DELETE: handle, OPTIONS: handle };
}
