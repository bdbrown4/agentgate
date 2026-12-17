import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { addAbortSignal } from 'node:stream';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// Federation, cross-origin Doctor probes and client metadata downloads share
// one public HTTPS transport. Check addresses in the connection's own lookup
// so DNS cannot change between validation and the socket connecting.

const BLOCKED = new BlockList();
// IPv4: this network, private, link-local, CGNAT, documentation, multicast,
// reserved and broadcast.
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24], // Deprecated 6to4 relay anycast.
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, 'ipv4');
}
// IPv6: unspecified/loopback-compatible, ULA, link-local, multicast, 6to4 and
// NAT64 (both can carry a private IPv4 destination inside), documentation.
// Node handles both forms of IPv4-mapped ::ffff:0:0/96 using the IPv4 rules.
// IPv4-compatible addresses (including :: and ::1) and the historical
// IPv4-translated prefix from RFC 2765 are distinct ranges.
BLOCKED.addSubnet('::', 96, 'ipv6');
BLOCKED.addSubnet('::ffff:0:0:0', 96, 'ipv6');
BLOCKED.addSubnet('fc00::', 7, 'ipv6');
BLOCKED.addSubnet('fe80::', 10, 'ipv6');
BLOCKED.addSubnet('fec0::', 10, 'ipv6'); // Deprecated site-local.
BLOCKED.addSubnet('ff00::', 8, 'ipv6');
BLOCKED.addSubnet('2001::', 32, 'ipv6'); // Teredo.
BLOCKED.addSubnet('2001:db8::', 32, 'ipv6');
BLOCKED.addSubnet('2002::', 16, 'ipv6');
BLOCKED.addSubnet('64:ff9b::', 96, 'ipv6');
BLOCKED.addSubnet('64:ff9b:1::', 48, 'ipv6'); // Local-use translation (RFC 8215).
BLOCKED.addSubnet('100::', 64, 'ipv6');

/** True only for a globally routable unicast address. */
export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family !== 6) return false;
  return !BLOCKED.check(address, 'ipv6');
};

/** dns.lookup-compatible resolver that only ever returns public addresses. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  const done = callback as (error: Error | null, address?: string | LookupAddress[], family?: number) => void;
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error);
    const resolved = addresses as LookupAddress[];
    // Any private answer rejects the whole name: a host that answers with
    // both is either misconfigured or trying to rebind us somewhere local.
    if (!resolved.length || resolved.some((entry) => !isPublicAddress(entry.address))) {
      return done(new PublicDestinationError(`Refusing to connect to a non-public address for ${hostname}`));
    }
    if (options?.all) return done(null, resolved);
    return done(null, resolved[0]!.address, resolved[0]!.family);
  });
};

export class PublicDestinationError extends Error {}

// Pull from the socket only as fast as the reader consumes. Cancel can race
// a pending read when an SSE client has already found the matching RPC reply.
function responseBody(response: IncomingMessage, signal: AbortSignal) {
  const chunks = addAbortSignal(signal, response)[Symbol.asyncIterator]();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await chunks.next();
      if (cancelled) return;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      cancelled = true;
      response.destroy();
    },
  }, { highWaterMark: 0 });
}

/** The caller checks the origin. Check the destination on the socket that will carry the exchange. */
export function publicHttpsRequest(target: URL, init: RequestInit & { headers: Headers; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { signal, method = 'GET', body } = init;
    signal.throwIfAborted();
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    // IP literals skip the connection's lookup callback.
    if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
        (isIP(hostname) && !isPublicAddress(hostname))) {
      throw new PublicDestinationError('Expected a public HTTPS destination');
    }
    if (body != null && typeof body !== 'string') throw new TypeError('Expected a JSON string');

    const headers = new Headers(init.headers);
    for (const name of ['host', 'connection', 'transfer-encoding', 'content-length', 'upgrade', 'proxy-authorization', 'cookie']) {
      headers.delete(name);
    }
    // Node HTTPS does not transparently decompress responses.
    headers.set('accept-encoding', 'identity');
    if (body != null) headers.set('content-length', String(Buffer.byteLength(body)));

    const request = https.request({
      hostname, port: target.port || 443, path: target.pathname + target.search,
      method, headers: Object.fromEntries(headers), signal,
      // No pooled socket from a different policy or process-wide proxy agent.
      agent: new https.Agent({ keepAlive: false, maxCachedSessions: 0 }),
      lookup: publicLookup, rejectUnauthorized: true,
    }, response => {
      try {
        const status = response.statusCode ?? 0;
        const redirect = status >= 300 && status < 400;
        if (redirect && init.redirect !== 'manual') throw new PublicDestinationError('Redirects are disabled');
        const responseHeaders = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        }
        if (redirect || status === 204 || status === 205 || method === 'HEAD') {
          response.destroy();
          return resolve(new Response(null, { status, headers: responseHeaders }));
        }
        resolve(new Response(responseBody(response, signal), { status, headers: responseHeaders }));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(body ?? undefined);
  });
}

/** Fetch client metadata without following redirects. */
export async function getPublicHttps(url: string, signal: AbortSignal): Promise<Response> {
  return publicHttpsRequest(new URL(url), {
    headers: new Headers({ accept: 'application/json' }), signal, redirect: 'manual',
  });
}
