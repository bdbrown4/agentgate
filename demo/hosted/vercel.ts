import { isIP } from 'node:net';
import { createCatalogService } from './service.ts';
import { dailyWriter, pagesCount, type PrivateStore } from './counts.ts';

// The platform sets these values for this deployment. Do not derive absolute
// discovery URLs from an arbitrary Host or forwarded authority.
const hosts = new Set([process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_URL,
  process.env.VERCEL_BRANCH_URL, process.env.CATALOG_HOST].filter(Boolean));
export function catalogAdapter(waitUntil: (task: Promise<void>) => void, blobs: PrivateStore) {
  const services = new Map<string, ReturnType<typeof createCatalogService>>();
  const store = dailyWriter(process.env, blobs);
  async function handle(request: Request): Promise<Response> {
    const { origin, protocol, host, pathname } = new URL(request.url);
    if (protocol !== 'https:' || !hosts.has(host)) return new Response(null, { status: 421 });
    const write = host === 'agentgate-mentor-catalog.vercel.app' ? store : undefined;
    if (pathname === '/count') return pagesCount(request, write, waitUntil);
    let service = services.get(origin);
    if (!service) {
      service = createCatalogService(origin, write, waitUntil);
      services.set(origin, service);
    }
    const ip = request.headers.get('x-vercel-forwarded-for')?.split(',').at(-1)?.trim();
    const response = await service(request, ip && isIP(ip) ? ip : undefined);
    response.headers.set('x-content-type-options', 'nosniff');
    // Keep negotiated HTML, Markdown and protocol responses out of shared caches.
    response.headers.set('cache-control', 'private, no-store');
    return response;
  }
  return { fetch: handle };
}
