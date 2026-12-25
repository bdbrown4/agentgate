import { isIP } from 'node:net';
import { ConfigurationError } from '../gateway.ts';
import { isPublicAddress } from '../public-https.ts';
import { FederationDestinationError } from './https.ts';
import { observeExchange, observeSwitch } from './inventory.ts';
import type { FederationControls, FederationEvent, FederationSource } from './types.ts';

type Policy = Pick<FederationControls, 'enabled' | 'onEvent'> & { origins?: ReadonlySet<string> };
type Protocol = FederationEvent['protocol'];
// Keep controls on the SDK's private source snapshot, including A2A route copies.
const policy = Symbol('federationControls');
type Source = FederationSource & { [policy]?: Policy & { protocol: Protocol } };

function invalid(reason: string): never {
  throw new ConfigurationError('Federation: ' + reason);
}

function origin(value: string) {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\*\s]+\/?$/i.test(value)) {
    invalid('allowedOrigins must contain exact HTTPS origins');
  }
  let target: URL;
  try { target = new URL(value); } catch { return invalid('invalid HTTPS origin'); }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (host.includes('*') || (isIP(host) && !isPublicAddress(host))) invalid('expected a public HTTPS origin');
  return target.origin;
}

export function compileControls(controls: FederationControls = {}): Policy {
  if (!controls || typeof controls !== 'object' || Array.isArray(controls)) invalid('invalid controls');
  const { allowedOrigins, enabled, onEvent } = controls;
  if (allowedOrigins !== undefined && !Array.isArray(allowedOrigins)) invalid('expected an array of allowedOrigins');
  if (enabled !== undefined && typeof enabled !== 'boolean' && typeof enabled !== 'function') invalid('invalid enabled switch');
  if (onEvent !== undefined && typeof onEvent !== 'function') invalid('invalid onEvent callback');
  return { enabled, onEvent, origins: allowedOrigins === undefined ? undefined : new Set(Array.from(allowedOrigins, origin)) };
}

export function attachControls<T extends FederationSource>(source: T, protocol: Protocol, controls: Policy): T {
  if (controls.origins) {
    if (!controls.origins.has(new URL(source.url).origin)) invalid('origin not allowed for ' + source.namespace);
    if (source.fetch || source.allowLoopback) invalid('allowedOrigins requires the built-in public HTTPS transport');
  }
  return Object.assign(source, { [policy]: { ...controls, protocol } });
}

export function observe(source: Source, operation: string, outcome: FederationEvent['outcome'], start: number) {
  observeExchange(source, operation, outcome, start);
  const config = source[policy];
  if (!config?.onEvent) return;
  try {
    const result = config.onEvent({
      protocol: config.protocol, namespace: source.namespace, operation, outcome,
      durationMs: Math.max(0, Date.now() - start),
    });
    void Promise.resolve(result).catch(() => {});
  } catch { /* Observers cannot interrupt requests or change their outcome. */ }
}

async function permitted(enabled: Policy['enabled']) {
  if (enabled === undefined) return true;
  try { return (typeof enabled === 'function' ? await enabled() : enabled) === true; }
  catch { return false; }
}

export async function canStart(controls: Policy, sources: Source[]) {
  if (controls.enabled === undefined) return true;
  const start = Date.now();
  const limit = sources.reduce((ms, s) => Math.min(ms, s.timeoutMs ?? 10000), 10000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), limit); });
    const allow = await Promise.race([permitted(controls.enabled), expired]);
    for (const source of sources) observeSwitch(source, allow === null ? 'timeout' : allow ? 'allowed' : 'blocked');
    if (allow) return true;
    for (const source of sources) observe(source, 'startup', allow === null ? 'timeout' : 'blocked', start);
    return false;
  } finally { clearTimeout(timer); }
}

/** The return value selects the restricted transport. Re-check even after discovery. */
export async function authorizeExchange(source: Source, target: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const controls = source[policy];
  const origins = controls?.origins;
  if (origins && !origins.has(target.origin)) {
    throw new FederationDestinationError('Federation disabled for this destination');
  }
  const allowed = await permitted(controls?.enabled);
  if (controls?.enabled !== undefined && !signal.aborted) observeSwitch(source, allowed ? 'allowed' : 'blocked');
  if (!allowed) {
    throw new FederationDestinationError('Federation disabled for this destination');
  }
  signal.throwIfAborted();
  return origins !== undefined;
}
