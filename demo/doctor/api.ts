import { isIP } from 'node:net';
import { CheckError, checkPage, pageAddress } from './service.ts';

const pages = 'https://bdbrown4.github.io';
const maxBody = 1024;

async function body(request: Request) {
  if (!request.body || Number(request.headers.get('content-length')) > maxBody) return;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBody);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > maxBody) return;
      bytes.set(value, offset);
      offset += value.length;
    }
    const parsed = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, offset)));
    if (parsed?.authorized !== true || Object.keys(parsed).length !== 2) return;
    return pageAddress(parsed.url);
  } catch { return; }
  finally { void reader.cancel().catch(() => {}); }
}

// Bounded one-minute counters local to this worker. Nothing is written to a
// database. The Vercel adapter trusts only the platform-supplied client IP.
export function createHandler(run = checkPage) {
  const clients = new Map<string, number>();
  const hosts = new Map<string, number>();
  const running = new Set<string>();
  let reset = 0;
  function take(map: Map<string, number>, key: string, max: number) {
    const used = map.get(key) ?? 0;
    if (used >= max || (!used && map.size >= 512)) return false;
    map.set(key, used + 1);
    return true;
  }
  return async (request: Request): Promise<Response> => {
    const {pathname, search} = new URL(request.url);
    const allowed = request.headers.get('origin') === pages;
    const headers = new Headers({
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'vary': 'Origin', 'referrer-policy': 'no-referrer',
    });
    if (allowed) {
      headers.set('access-control-allow-origin', pages);
      headers.set('access-control-allow-methods', 'POST, OPTIONS');
      headers.set('access-control-allow-headers', 'Content-Type');
      headers.set('access-control-expose-headers', 'Retry-After');
    }
    const error = (status: number, reason: string) => Response.json({ error: reason }, { status, headers });
    const limited = (seconds: number) => {
      headers.set('retry-after', String(seconds));
      return error(429, 'busy');
    };
    if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      headers.set('location', pages + '/agentgate/doctor/');
      return new Response(null, { status: 302, headers });
    }
    if (pathname === '/health' && request.method === 'GET') return Response.json({ ok: true }, { headers });
    if (pathname !== '/check' || search) return error(404, 'unknown');
    if (!allowed) return error(403, 'origin');
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers});
    if (request.method !== 'POST') {
      headers.set('allow', 'POST, OPTIONS');
      return error(405, 'method');
    }
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return error(415, 'format');
    const address = request.headers.get('x-vercel-forwarded-for')?.split(',').at(-1)?.trim();
    const now = Date.now();
    if (now >= reset) {
      clients.clear();
      hosts.clear();
      reset = now + 60_000;
    }
    const retry = Math.max(1, Math.ceil((reset - now) / 1000));
    if (!take(clients, address && isIP(address) ? address : 'unattributed', 6)) return limited(retry);
    const page = await body(request);
    if (!page) return error(400, 'address');
    const host = page.hostname;
    if (running.has(host) || running.size >= 8) return limited(5);
    if (!take(hosts, host, 12)) return limited(retry);
    running.add(host);
    try {
      const result = await run(page, request.signal);
      return Response.json(result, { headers });
    } catch (e) {
      const code = e instanceof CheckError ? e.reason : 'unavailable';
      return error(code === 'timeout' ? 504 : 422, code);
    } finally {
      running.delete(host);
    }
  };
}

export default { fetch: createHandler() };
