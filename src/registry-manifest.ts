import { SERVER_CARD_SCHEMA_URL } from './surfaces/media-types.ts';

/** MCP Registry server.json schema for remote-only listings. */
export const REGISTRY_SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';

const iconTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml', 'image/webp'] as const;

/** The public, fixed-URL subset of server.json produced by AgentGate. */
export interface RegistryManifest {
  $schema: typeof REGISTRY_SCHEMA_URL;
  name: string;
  title?: string;
  description: string;
  version: string;
  websiteUrl?: string;
  icons?: {
    src: string;
    mimeType?: typeof iconTypes[number];
    sizes?: string[];
    theme?: 'light' | 'dark';
  }[];
  remotes: { type: 'streamable-http' | 'sse'; url: string }[];
}

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Shared by the local manifest check and Doctor's opt-in registry lookup. */
export function isRegistryName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length > 200) return false;
  const [namespace, server, extra] = name.split('/');
  // The registry's server-side namePartPattern also requires two or more
  // characters and alphanumeric ends, beyond the published JSON Schema.
  return extra === undefined && namespace.includes('.') && namespace.split('.').every(label => dnsLabel.test(label))
    && !!server && /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(server);
}

function check(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new TypeError(problem);
}

// Reject extensions we cannot represent safely. Never include arbitrary keys,
// values or JSON parser diagnostics in errors printed by the CLI.
function fields(value: unknown, keys: string[], path: string): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), path + ' must be an object');
  check(Object.keys(value).every(key => keys.includes(key)), path + ' has unsupported fields');
}

function label(value: unknown, path: string): string {
  check(typeof value === 'string' && value.length > 0 && value.trim() === value &&
    value.length <= 200 && [...value].length <= 100 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value),
    path + ' must be a single line of 1–100 characters');
  return value;
}

// This check is entirely offline. A syntactically public DNS name still needs
// DNS, reachability and ownership checks by the publisher and registry.
const localNames = /(?:^|\.)(?:localhost|local|internal|home\.arpa|invalid|onion|lan|localtest\.me|lvh\.me|vcap\.me|nip\.io|sslip\.io|xip\.io|traefik\.me)$/;

function publicUrl(value: unknown, path: string, limit = 4096): string {
  const problem = path + ' must be a fixed public HTTPS URL without credentials, query or fragment';
  check(typeof value === 'string' && value.length <= limit &&
    /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*)?$/.test(value) &&
    !/%(?![0-9a-f]{2})|%7[bd]/i.test(value), problem);
  const parsed = URL.parse(value);
  check(parsed && parsed.port !== '0' && parsed.hostname.length <= 253 && !localNames.test(parsed.hostname), problem);
  const parts = parsed.hostname.split('.');
  check(parts.length > 1 && parts.every(part => dnsLabel.test(part)) && /^[a-z]{2}/.test(parts.at(-1)!), problem);
  return value;
}

function icon(value: unknown, index: number): NonNullable<RegistryManifest['icons']>[number] {
  const path = 'icons[' + index + ']';
  fields(value, ['src', 'mimeType', 'sizes', 'theme'], path);
  const result: NonNullable<RegistryManifest['icons']>[number] = { src: publicUrl(value.src, path + '.src', 255) };
  if ('mimeType' in value) {
    const mime = iconTypes.find(type => type === value.mimeType);
    check(mime, path + '.mimeType must be a supported image type');
    result.mimeType = mime;
  }
  if ('theme' in value) {
    check(value.theme === 'light' || value.theme === 'dark', path + '.theme must be light or dark');
    result.theme = value.theme;
  }
  if ('sizes' in value) {
    check(Array.isArray(value.sizes), path + '.sizes must be an array');
    result.sizes = Array.from(value.sizes, size => {
      check(typeof size === 'string' && size.length <= 4096 && /^(?:[0-9]+x[0-9]+|any)$/.test(size),
        path + '.sizes must use WxH or any');
      return size;
    });
  }
  return result;
}

const listingKeys = ['$schema', 'name', 'title', 'description', 'version', 'websiteUrl', 'icons', 'remotes'];
const cardKeys = [...listingKeys, 'capabilities', 'protocolVersion', 'supportedProtocolVersions', 'transport'];

// Only carry display metadata and connection coordinates across formats.
// AgentGate's compatibility fields and protocol revisions belong to the card.
function parse(value: unknown, card: boolean): RegistryManifest {
  fields(value, card ? cardKeys : listingKeys, card ? 'connection card' : 'server.json');
  check(value.$schema === (card ? SERVER_CARD_SCHEMA_URL : REGISTRY_SCHEMA_URL),
    card ? 'expected a v1 MCP connection card' : 'expected the 2025-12-11 MCP Registry $schema');
  const { name, version, remotes } = value;
  check(isRegistryName(name), 'name must identify a server in a reverse-DNS namespace, e.g. com.example/store');
  check(typeof version === 'string' && version.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(version) &&
    !/^latest$|(?:^|\.)x(?:[.+-]|$)/i.test(version), 'version must be a specific release');
  check(Array.isArray(remotes) && remotes.length > 0, 'remotes must contain at least one public endpoint');
  const urls = new Set<string>();
  const hosts = new Set<string>();
  const result: RegistryManifest = {
    $schema: REGISTRY_SCHEMA_URL,
    name,
    description: label(value.description, 'description'),
    version,
    remotes: Array.from(remotes, (remote, index) => {
      const path = 'remotes[' + index + ']';
      fields(remote, card ? ['type', 'url', 'supportedProtocolVersions'] : ['type', 'url'], path);
      const { type } = remote;
      check(type === 'streamable-http' || type === 'sse', path + '.type must be streamable-http or sse');
      const url = publicUrl(remote.url, path + '.url');
      const { href, hostname } = new URL(url);
      check(!urls.has(href), path + ' repeats an endpoint');
      urls.add(href);
      hosts.add(hostname);
      return { type, url };
    }),
  };
  check(hosts.size <= 32, 'remotes exceed the 32-host registry limit');
  if (card && 'transport' in value) {
    const { transport } = value;
    fields(transport, ['type', 'url'], 'transport');
    check(result.remotes.some(r => r.type === transport.type && r.url === transport.url),
      'transport must match a listed remote');
  }
  if ('title' in value) result.title = label(value.title, 'title');
  if ('websiteUrl' in value) result.websiteUrl = publicUrl(value.websiteUrl, 'websiteUrl');
  if ('icons' in value) {
    check(Array.isArray(value.icons), 'icons must be an array');
    result.icons = Array.from(value.icons, icon);
  }
  // The registry bounds the compact, Go-encoded submission. Its JSON encoder
  // escapes HTML metacharacters even inside strings.
  const json = JSON.stringify(result).replace(/[<>&]/g, '\\u0000');
  check(new TextEncoder().encode(json).length <= 128 * 1024, 'server.json exceeds the 128 KiB registry limit');
  return result;
}

/**
 * Convert a public v1 MCP connection card into a fresh, remote-only server.json.
 * Throws TypeError for unsupported profiles such as headers, templates and
 * packages. Only use reviewed public copy and URLs. No I/O or publication.
 */
export function buildRegistryManifest(card: unknown): RegistryManifest {
  return parse(card, true);
}

/**
 * Check AgentGate's fixed-URL registry profile offline. Return the first error,
 * or null on success. The registry makes the final publication decision.
 */
export function validateRegistryManifest(manifest: unknown): string | null {
  try {
    parse(manifest, false);
    return null;
  } catch (error) {
    return error instanceof TypeError ? error.message : 'invalid server.json';
  }
}
