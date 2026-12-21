import type { Operation } from './operations.ts';
import { UcpError } from './operations.ts';

/** Revision shared by the shopping profile, platform negotiation and both transport bindings. */
export const UCP_VERSION = '2026-08-25';
/** Public provider descriptors by reverse-domain name. Merchant credentials stay on the server. */
export type UcpPaymentHandlers = Readonly<Record<string, readonly {
  id: string; version: string; schema: string; spec: string;
}[]>>;

export function publicHandlers(input: UcpPaymentHandlers): UcpPaymentHandlers {
  const ids = new Set<string>();
  return Object.fromEntries(Object.entries(input).map(([name, entries]) => {
    if (!/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/.test(name) || !Array.isArray(entries) || !entries.length) {
      throw new TypeError('Invalid payment handler name or list');
    }
    return [name, entries.map(({ id, version, schema, spec }) => {
      if (!id || typeof id !== 'string' || ids.has(id) || !/^\d{4}-\d\d-\d\d$/.test(version)) {
        throw new TypeError('Expected unique merchant handler IDs and dated revisions');
      }
      for (const value of [schema, spec]) {
        const url = new URL(value);
        const authority = url.hostname.split('.').reverse().join('.');
        if (url.protocol !== 'https:' || url.username || url.password || url.search ||
            (name !== authority && !name.startsWith(authority + '.'))) throw new TypeError('Invalid payment handler authority');
      }
      ids.add(id);
      return { id, version, schema, spec };
    })];
  }));
}
const root = 'https://ucp.dev/' + UCP_VERSION;
const shopping = 'dev.ucp.shopping';
const transports = ['rest', 'mcp'] as const;

export function siteOrigin(site: string) {
  const url = new URL(site);
  if (site !== url.origin && site !== url.origin + '/') throw new TypeError('Expected a bare UCP site origin');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new TypeError('UCP requires HTTPS outside loopback');
  }
  return url.origin;
}

export function profile(capabilities: Iterable<Operation['capability']>, site?: string) {
  const services = transports.map(transport => ({
    version: UCP_VERSION, transport, spec: root + '/specification/overview',
    schema: root + '/services/shopping/' + (transport === 'mcp' ? 'mcp.openrpc.json' : 'rest.openapi.json'),
    ...(site && { endpoint: site + (transport === 'mcp' ? '/ucp/mcp' : '/ucp') }),
  }));
  const entries = Array.from(new Set(capabilities), name => [
    shopping + '.' + name, [{
      version: UCP_VERSION,
      spec: root + '/specification/shopping/' + name.replace('.', '/'),
      schema: root + '/schemas/shopping/' + name.replace('.', '_') + '.json',
    }],
  ] as const);
  return { ucp: { version: UCP_VERSION, services: { [shopping]: services }, capabilities: Object.fromEntries(entries), payment_handlers: {} } };
}

/** Reference platform with both bindings and no payment capability. */
export function ucpCatalogPlatform() {
  return profile(['catalog.search', 'catalog.lookup']);
}

export function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function supports(value: unknown, transport?: string): boolean {
  return Array.isArray(value) && value.some(v => record(v) && v.version === UCP_VERSION &&
    (!transport || v.transport === transport) && typeof v.schema === 'string' && typeof v.spec === 'string' &&
    v.schema.startsWith('https://') && v.spec.startsWith('https://'));
}

/** Operator-provided platform snapshots. A URL by itself is never an identity. */
export function pinPlatforms(platforms: Readonly<Record<string, unknown>>, handlers: UcpPaymentHandlers) {
  const pins = new Map<string, unknown>();
  for (const [url, value] of Object.entries(platforms)) {
    const origin = siteOrigin(new URL(url).origin);
    if (url !== origin + '/.well-known/ucp') throw new TypeError('Expected a canonical platform /.well-known/ucp URL');
    if (!record(value) || !record(value.ucp) || typeof value.ucp.version !== 'string' ||
        !record(value.ucp.capabilities) || !record(value.ucp.services) || !record(value.ucp.payment_handlers)) {
      throw new TypeError('Invalid pinned UCP profile');
    }
    pins.set(url, structuredClone(value.ucp));
  }
  if (!pins.size) throw new TypeError('Configure at least one pinned UCP platform');
  return (url: string, transport: 'rest' | 'mcp', operation: Operation) => {
    const ucp = pins.get(url);
    if (!record(ucp)) throw new UcpError(403, 'platform_unsupported', 'Unrecognized UCP platform');
    if (ucp.version !== UCP_VERSION) throw new UcpError(400, 'version_unsupported', 'Unsupported UCP version');
    const capability = shopping + '.' + operation.capability;
    if (!record(ucp.services) || !supports(ucp.services[shopping], transport) ||
        !record(ucp.capabilities) || !supports(ucp.capabilities[capability])) {
      throw new UcpError(400, 'capabilities_incompatible', 'No matching UCP binding or capability');
    }
    const payment_handlers: Record<string, UcpPaymentHandlers[string]> = {};
    if (operation.capability === 'checkout' && record(ucp.payment_handlers)) {
      for (const [name, entries] of Object.entries(handlers)) {
        const peers = ucp.payment_handlers[name];
        if (!Array.isArray(peers)) continue;
        const matches = entries.filter(h => peers.some(p => record(p) && p.version === h.version &&
          p.schema === h.schema && p.spec === h.spec && typeof p.id === 'string' && p.id.length));
        if (matches.length) payment_handlers[name] = matches;
      }
    }
    return { version: UCP_VERSION, status: 'success', capabilities: { [capability]: [{ version: UCP_VERSION }] },
      ...(operation.capability === 'checkout' && { payment_handlers }) };
  };
}
