import type { DoctorCheck } from './doctor.ts';
import { isRecord } from './doctor-tools.ts';

export const UCP_PROFILE_PATH = '/.well-known/ucp';

const profile = { id: 'front-door.ucp', title: 'UCP business profile at the domain root' };
const transports = new Set(['rest', 'mcp', 'a2a', 'embedded']);
const reverseDomain = /^[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+$/;
const named = (value: unknown): value is string => typeof value === 'string' && reverseDomain.test(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

function version(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Schema authority is derived from the reverse-domain name. The endpoint
// itself can be operated by a third party. No URL here is ever dereferenced.
function https(value: unknown, namespace?: string): boolean {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (!namespace) return true;
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return false;
  const authority = host.split('.').reverse().join('.');
  return namespace === authority || namespace.startsWith(authority + '.');
}

function endpoint(value: unknown, profileUrl?: string): boolean {
  if (https(value)) return true;
  // Mirror the SDK's local-development exception only on the same loopback origin.
  if (!profileUrl || typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'http:' && !url.username && !url.password &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === new URL(profileUrl).origin;
}

function publicKeys(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const key of value) {
    if (!isRecord(key) || !nonempty(key.kid) || seen.has(key.kid) || !nonempty(key.kty)) return false;
    if (['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(name => Object.hasOwn(key, name))) return false;
    if (key.kty === 'EC' && !nonempty(key.y)) return false;
    if ((key.kty === 'EC' || key.kty === 'OKP') && (!nonempty(key.crv) || !nonempty(key.x))) return false;
    seen.add(key.kid);
  }
  return true;
}

function fail(observed: string): DoctorCheck {
  return { ...profile, status: 'fail', observed,
    remediation: 'Serve the public business profile as application/json at /.well-known/ucp and check its declared UCP revision.' };
}

/** Structural diagnostics only. Keep arbitrary profile text, URLs and key
 * material out of the report. Component versions can differ from ucp.version. */
export function ucpProfileCheck(response: { status: number; contentType: string; body: string; url?: string } | undefined,
  advertised: boolean): DoctorCheck {
  const type = response?.contentType.split(';')[0].trim().toLowerCase();
  if (!advertised && (response?.status !== 200 || type === 'text/html' || type === 'application/xhtml+xml')) {
    return { ...profile, status: 'skip', observed: 'no public UCP profile detected' };
  }
  if (!response) return fail('advertised profile could not be read within the request limits');
  if (response.status !== 200) return fail('HTTP ' + response.status + ' at /.well-known/ucp');
  if (type !== 'application/json') return fail('expected application/json');
  let data: unknown;
  try { data = JSON.parse(response.body); } catch { return fail('invalid JSON'); }
  if (!isRecord(data) || !isRecord(data.ucp) || !version(data.ucp.version)) return fail('expected a dated ucp.version');
  const ucp = data.ucp;
  for (const field of ['keys', 'signing_keys']) {
    if (field in data && !publicKeys(data[field])) return fail('expected public keys with unique key IDs in ' + field);
  }
  const revision = ucp.version;
  if (revision !== '2026-04-08' && revision !== '2026-08-25') {
    return { ...profile, status: 'warn', observed: 'unverified UCP revision ' + revision };
  }
  if (ucp.supported_versions !== undefined) {
    if (!isRecord(ucp.supported_versions) || Object.entries(ucp.supported_versions).some(([older, url]) =>
      !version(older) || older >= revision || !https(url))) {
      return fail('ucp.supported_versions must map older revisions to HTTPS profile URLs');
    }
  }
  const bindings = new Set<string>();
  let capabilities = 0;
  for (const field of ['services', 'capabilities', 'payment_handlers'] as const) {
    const registry = ucp[field];
    if (field === 'capabilities' && registry === undefined) continue;
    if (!isRecord(registry)) return fail('expected a ucp.' + field + ' object');
    for (const [name, declarations] of Object.entries(registry)) {
      if (!named(name) || !Array.isArray(declarations) || !declarations.length) {
        return fail('expected reverse-domain names and declaration arrays in ucp.' + field);
      }
      for (const item of declarations) {
        if (!isRecord(item) || !version(item.version)) return fail('invalid declaration or component version in ucp.' + field);
        if ('config' in item && !isRecord(item.config)) return fail('invalid config in ucp.' + field);
        if ('spec' in item && !https(item.spec)) return fail('expected an HTTPS spec URL in ucp.' + field);
        if ('schema' in item && !https(item.schema, name)) return fail('invalid schema URL or namespace authority in ucp.' + field);
        if (field === 'services') {
          if (typeof item.transport !== 'string' || !transports.has(item.transport)) return fail('invalid service transport');
          if ((item.transport !== 'embedded' || 'endpoint' in item) && !endpoint(item.endpoint, response.url)) {
            return fail('expected an HTTPS service endpoint');
          }
          bindings.add(item.transport);
        } else if (field === 'capabilities') {
          if (revision === '2026-08-25' && !('schema' in item)) return fail('missing capability schema URL');
          if ('extends' in item) {
            const parents = Array.isArray(item.extends) ? item.extends : [item.extends];
            if (!parents.length || !parents.every(named)) return fail('invalid capability extends declaration');
          }
          capabilities++;
        } else if (!nonempty(item.id)) return fail('missing payment handler ID');
      }
    }
  }
  const observed = 'UCP ' + revision + ', capability declarations: ' + capabilities +
    ', transports: ' + ([...bindings].sort().join(', ') || 'none');
  return { ...profile, status: 'pass', observed };
}
