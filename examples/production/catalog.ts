/**
 * Deterministic catalog backend for the production reference and its
 * benchmark. A plain HTTP service so gateway latency can be separated from
 * upstream handler time.
 */
import { createServer, type Server } from 'node:http';

export interface Product {
  id: string;
  name: string;
  price: number;
  stock: number;
}

export const PRODUCTS: Product[] = [
  { id: 'kettle-01', name: 'Stainless kettle', price: 34, stock: 12 },
  { id: 'pan-12', name: '12-inch skillet', price: 49, stock: 6 },
  { id: 'board-maple', name: 'Maple cutting board', price: 22, stock: 20 },
  { id: 'thermo-pro', name: 'Instant thermometer', price: 19, stock: 0 },
  { id: 'apron-wax', name: 'Waxed canvas apron', price: 28, stock: 8 },
];

export function searchProducts(query: string): Product[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return PRODUCTS;
  return PRODUCTS.filter(
    (product) => product.name.toLowerCase().includes(needle) || product.id.includes(needle),
  );
}

export interface CatalogService {
  url: string;
  close(): Promise<void>;
  /** Upstream handler time, for subtracting the backend from gateway latency. */
  stats(): { requests: number; handlerMs: number };
}

export async function startCatalogService(port = 0, host = '127.0.0.1'): Promise<CatalogService> {
  let requests = 0;
  let handlerMs = 0;
  const server: Server = createServer((request, response) => {
    const started = performance.now();
    const url = new URL(request.url ?? '/', `http://${host}`);
    if (url.pathname === '/search') {
      const results = searchProducts(url.searchParams.get('q') ?? '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(results));
    } else if (url.pathname.startsWith('/product/')) {
      const product = PRODUCTS.find((entry) => entry.id === url.pathname.slice('/product/'.length));
      if (product) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(product));
      } else {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'not found' }));
      }
    } else {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    }
    requests += 1;
    handlerMs += performance.now() - started;
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    stats: () => ({ requests, handlerMs }),
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/** Fetches the catalog service, timing only the upstream wait. */
export async function fetchCatalog(
  catalogUrl: string,
  path: string,
): Promise<{ body: unknown; upstreamMs: number }> {
  const started = performance.now();
  const response = await fetch(`${catalogUrl}${path}`);
  const body = (await response.json()) as unknown;
  return { body, upstreamMs: performance.now() - started };
}
