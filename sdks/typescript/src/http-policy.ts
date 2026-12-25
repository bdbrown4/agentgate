import type { CorsOptions } from './types.ts';

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

// Parse only an authority, never a URL with a path or user information.
function authority(value: string, protocol: string): string | undefined {
  if (!/^(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::\d{1,5})?$/i.test(value)) return;
  try {
    return new URL(protocol + '//' + value).host;
  } catch {
    return;
  }
}

// An Origin field is a single serialized HTTP(S) origin, without a path.
function explicitOrigin(value: string, cors?: CorsOptions): boolean {
  if (!Array.isArray(cors?.origins) || !cors.origins.includes(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}

export function mcpRequestPolicy(siteUrl: string, additionalHosts: readonly string[] = []) {
  const site = new URL(siteUrl);
  if (!['http:', 'https:'].includes(site.protocol) || site.username || site.password) {
    throw new TypeError('MCP requires an HTTP(S) site.url without credentials.');
  }
  const hosts = new Set([site.host]);
  if (!Array.isArray(additionalHosts)) throw new TypeError('mcp.allowedHosts must be an array of hosts.');
  for (const entry of additionalHosts) {
    const host = typeof entry === 'string' && authority(entry, site.protocol);
    if (!host) throw new TypeError('mcp.allowedHosts entries must be exact hosts with an optional port.');
    hosts.add(host);
  }

  return (url: URL, headers: Headers, cors?: CorsOptions): boolean => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    // Fetch runtimes can omit Host. Node adapters supply the effective
    // authority. Never infer a browser allowlist from forwarded headers here.
    const host = headers.get('host');
    if (host !== null && authority(host, url.protocol) !== url.host) return false;
    const local = loopback.has(url.hostname);
    if (!local && !hosts.has(url.host)) return false;

    const origin = headers.get('origin');
    if (origin === null) return true; // Native clients normally omit Origin.
    if (local && origin === url.origin) return true;
    return (hosts.has(url.host) && origin === site.origin) || explicitOrigin(origin, cors);
  };
}

/** Only called for OPTIONS. Restrict the legacy grant to a named browser origin. */
export function privateNetworkOrigin(request: Request, cors?: CorsOptions): string | undefined {
  if (cors?.allowPrivateNetwork !== true || !request.headers.get('access-control-request-method') ||
      request.headers.get('access-control-request-private-network') !== 'true') return;
  const origin = request.headers.get('origin');
  if (origin && explicitOrigin(origin, cors)) return origin;
}
