import { request as httpsRequest } from 'node:https';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

// The transport for client metadata documents (CIMD): a client names an https
// URL, so the gateway must not be talked into connecting to the machine it
// runs on (or the network around it). A hostname check alone is not enough -
// DNS can answer with anything - so the address is checked where the socket
// actually resolves it: in the lookup the connection uses.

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
BLOCKED.addSubnet('ff00::', 8, 'ipv6');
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
      return done(new Error(`Refusing to connect to a non-public address for ${hostname}`));
    }
    if (options?.all) return done(null, resolved);
    return done(null, resolved[0]!.address, resolved[0]!.family);
  });
};

/**
 * GET an https URL over a connection whose resolved address was checked to be
 * public. Redirects are returned as-is (never followed), and the caller's
 * signal bounds the whole request.
 */
export const getPublicHttps = (url: string, signal: AbortSignal): Promise<Response> =>
  new Promise<Response>((resolve, reject) => {
    // lookup() is skipped for an IP literal, so a literal has to be checked
    // here; a hostname is checked in the lookup the connection itself uses.
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
    if (isIP(hostname) && !isPublicAddress(hostname)) {
      reject(new Error(`Refusing to connect to a non-public address for ${hostname}`));
      return;
    }
    const request = httpsRequest(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      lookup: publicLookup,
      signal,
    }, (response) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          response.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
          response.on('end', () => {
            try {
              controller.close();
            } catch {
              // already closed by a cancel
            }
          });
          response.on('error', (error) => controller.error(error));
        },
        cancel() {
          response.destroy();
        },
      });
      resolve(new Response(body, { status: response.statusCode ?? 0, headers: response.headers as HeadersInit }));
    });
    request.on('error', reject);
    request.end();
  });
