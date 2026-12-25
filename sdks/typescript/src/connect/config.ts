import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { parseJsonObject } from '../strict-json.ts';
import { isPublicAddress, publicHttpsRequest } from '../public-https.ts';
import type { FederatedAccess, FederatedMcp, FederationSource } from '../federation/types.ts';

/** Only these messages (written locally, never assembled from a peer's reply) go to stderr. */
export class ConnectError extends Error {}
export function requireValue(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ConnectError(message);
}
type ObjectValue = Record<string, unknown>;
export function object(value: unknown, label: string, fields?: string[]): ObjectValue {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), label + ' must be an object');
  if (fields) requireValue(Object.keys(value).every(key => fields.includes(key)), 'Unknown field in ' + label);
  return value as ObjectValue;
}
export function array(value: unknown, label: string): unknown[] {
  if (value === undefined) return [];
  requireValue(Array.isArray(value) && value.length <= 64, label + ' must be an array with at most 64 entries');
  return value;
}
export function text(value: unknown, label: string, max = 128): string {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= max &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value), 'Invalid ' + label);
  return value;
}
export function positive(value: unknown, label: string, max: number): number {
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max, 'Invalid ' + label);
  return value;
}
export async function readConfig(path: string): Promise<ObjectValue> {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size > 1024 * 1024) throw new Error();
    return parseJsonObject(await readFile(path));
  } catch {
    throw new ConnectError('Expected a regular UTF-8 JSON file up to 1 MiB without duplicate keys');
  }
}
export async function adjacent(path: string, file: unknown) {
  requireValue(typeof file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json$/.test(file),
    'Use a sibling .json filename for each source or API document');
  return readConfig(join(dirname(path), file));
}

export function scopes(value: unknown) {
  const names = array(value, 'scopes').map(name => text(name, 'scope', 96));
  requireValue(names.length && new Set(names).size === names.length &&
    names.every(name => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(name)), 'Use nonempty, unique, explicit scopes');
  return names;
}
export type Grants = readonly { scopes: string[] }[];
export function access(policy: ObjectValue, grants: Grants): FederatedAccess {
  if (policy.public === true && policy.scopes === undefined) return { public: true };
  requireValue(policy.public === undefined && policy.scopes !== undefined, 'Choose public: true or a nonempty scopes list');
  const required = scopes(policy.scopes);
  requireValue(grants.some(client => required.every(scope => client.scopes.includes(scope))),
    'No client grants all required scopes');
  return { scopes: required };
}
export function policies(value: unknown, grants: Grants): FederatedMcp['tools'] {
  const entries = Object.entries(object(value, 'tools'));
  requireValue(entries.length > 0 && entries.length <= 128, 'Select 1 to 128 tools per source');
  return Object.fromEntries(entries.map(([name, declaration]) => {
    requireValue(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,77}$/.test(name), 'Invalid tool name or operation ID');
    const policy = object(declaration, 'tool policy', ['public', 'scopes', 'annotations']);
    const rule = access(policy, grants);
    if (policy.annotations === undefined) return [name, rule];
    const hints = object(policy.annotations, 'annotations',
      ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);
    requireValue(Object.values(hints).every(value => typeof value === 'boolean'), 'Expected boolean tool hints');
    return [name, { ...rule, annotations: { ...hints } }];
  }));
}

/** One credential per privilege boundary. Never expand secrets into URLs or discovery documents. */
export function credentials(env: NodeJS.ProcessEnv, offline: boolean) {
  const used = new Set<string>();
  return (value: unknown) => {
    const name = text(value, 'credential environment variable');
    requireValue(/^AGENTGATE_[A-Z][A-Z0-9_]{0,95}$/.test(name), 'Use an AGENTGATE_ environment variable');
    const secret = offline ? 'offline-configuration-validation-' + name : env[name];
    requireValue(secret && /^[A-Za-z0-9._~+/-]{32,2048}={0,2}$/.test(secret), 'Missing or invalid credential in ' + name);
    requireValue(!used.has(secret), 'Use a different credential for each client and source');
    used.add(secret);
    return secret;
  };
}
const localHosts = new Set(['127.0.0.1', '[::1]']);
export function address(value: unknown, site = false): URL {
  const raw = text(value, 'URL', 2048);
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConnectError('Expected an absolute URL'); }
  const local = localHosts.has(url.hostname);
  requireValue(/^https?:\/\/[^/?#@\\\s*]+(?:\/|$)/i.test(raw) &&
    !url.username && !url.password && !/[?#\\\s]/.test(raw) &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && (local || (site && url.hostname === 'localhost')))) &&
    (!site || url.pathname === '/'), 'Use HTTPS or an explicit HTTP loopback address without userinfo, query or fragment');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!site && url.protocol === 'https:') {
    requireValue(host !== 'localhost' && (!isIP(host) || isPublicAddress(host)), 'Expected a public HTTPS address');
  }
  return url;
}
export const sourceFields = ['namespace', 'url', 'allowLoopback', 'tokenEnv', 'timeoutMs'];
export function source(raw: ObjectValue, credential: ReturnType<typeof credentials>, seen: Set<string>): FederationSource {
  const namespace = text(raw.namespace, 'namespace', 48);
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(namespace) && !namespace.includes('__') &&
    !seen.has(namespace), 'Use a unique namespace without double underscores');
  seen.add(namespace);
  const url = address(raw.url);
  const local = url.protocol === 'http:';
  requireValue(local ? raw.allowLoopback === true : raw.allowLoopback === undefined || raw.allowLoopback === false,
    'Set allowLoopback: true only on explicit HTTP loopback sources');
  const timeoutMs = raw.timeoutMs === undefined ? 10000 : positive(raw.timeoutMs, 'timeoutMs', 60000);
  const key = raw.tokenEnv === undefined ? undefined : credential(raw.tokenEnv);
  return {
    namespace, url: url.href, timeoutMs, allowLoopback: local,
    ...(key && { headers: () => ({ authorization: 'Bearer ' + key }) }),
    // Decide per source so an explicitly enabled local peer never weakens HTTPS validation elsewhere.
    async fetch(input, init) {
      const target = new URL(input instanceof Request ? input.url : String(input));
      requireValue(target.origin === url.origin && !target.username && !target.password && !target.hash && init?.signal,
        'Invalid upstream request');
      if (local) return fetch(target, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' });
      return publicHttpsRequest(target, { ...init, signal: init.signal, headers: new Headers(init.headers), redirect: 'error' });
    },
  };
}
