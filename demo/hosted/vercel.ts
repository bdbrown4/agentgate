import { isIP } from 'node:net';
import { createCatalogService } from './service.ts';

// The platform sets these values for this deployment. Do not derive absolute
// discovery URLs from an arbitrary Host or forwarded authority.
const hosts = new Set([process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_URL,
  process.env.VERCEL_BRANCH_URL, process.env.CATALOG_HOST].filter(Boolean));
const services = new Map<string, ReturnType<typeof createCatalogService>>();

export default {
  async fetch(request: Request): Promise<Response> {
    const { origin, protocol, host } = new URL(request.url);
    if (protocol !== 'https:' || !hosts.has(host)) return new Response(null, { status: 421 });
    let service = services.get(origin);
    if (!service) {
      service = createCatalogService(origin);
      services.set(origin, service);
    }
    const ip = request.headers.get('x-vercel-forwarded-for')?.split(',').at(-1)?.trim();
    const response = await service(request, ip && isIP(ip) ? ip : undefined);
    response.headers.set('x-content-type-options', 'nosniff');
    // Keep negotiated HTML, Markdown and protocol responses out of shared caches.
    response.headers.set('cache-control', 'private, no-store');
    return response;
  },
};
