import { isRecord } from '../json-object.ts';
import type { FederationEvent, FederationSource } from './types.ts';
import { authorizeExchange, observe } from './controls.ts';
import { FederationDestinationError, publicFederationRequest } from './https.ts';

const maxBytes = 4 * 1024 * 1024;
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function endpoint(source: FederationSource, url = source.url): URL {
  const target = new URL(url);
  const local = source.allowLoopback === true && target.protocol === 'http:' && loopback.has(target.hostname);
  if ((target.protocol !== 'https:' && !local) || target.username || target.password || target.hash ||
      target.origin !== new URL(source.url).origin) {
    throw new Error('Use a fixed HTTPS service URL and a same-origin card.');
  }
  return target;
}

interface Exchange {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  notification?: boolean;
}

async function request(source: FederationSource, url: string, init: RequestInit, signal: AbortSignal) {
  const target = endpoint(source, url);
  // Don't consult service credentials while stopped. An asynchronous provider
  // may take time, so re-read the switch just before opening the connection.
  if (source.headers) await authorizeExchange(source, target, signal);
  const headers = new Headers(await source.headers?.());
  for (const field of ['host', 'connection', 'content-length', 'transfer-encoding', 'cookie', 'proxy-authorization',
    'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'a2a-version']) {
    headers.delete(field);
  }
  for (const key of [...headers.keys()]) if (key.startsWith('mcp-param-')) headers.delete(key);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const restricted = await authorizeExchange(source, target, signal);
  if (restricted) return publicFederationRequest(target, { ...init, headers, signal });
  signal.throwIfAborted();
  const fetcher = source.fetch ?? globalThis.fetch;
  return fetcher(target.href, { ...init, headers, signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
}

// Stop waiting even when an asynchronous header provider or custom transport ignores abort.
async function timed<T>(source: FederationSource, operation: string, parent: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>, timeoutMs = source.timeoutMs ?? 10000): Promise<T> {
  const start = Date.now();
  let outcome: FederationEvent['outcome'] = 'ok';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeoutMs);
  try {
    parent?.throwIfAborted();
    parent?.addEventListener('abort', cancel, { once: true });
    const deadline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('Remote deadline exceeded')), { once: true });
    });
    return await Promise.race([run(controller.signal), deadline]);
  } catch (error) {
    if (parent?.aborted) outcome = parent.reason === 'timeout' || parent.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
    else if (controller.signal.aborted) outcome = 'timeout';
    else outcome = error instanceof FederationDestinationError ? 'blocked' : 'failed';
    // Host headers, URLs, arbitrary upstream JSON and error details stay on the service side.
    throw new Error('Federation request failed for ' + source.namespace);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
    observe(source, operation, outcome, start);
  }
}

function envelope(value: unknown, id: string): unknown {
  if (!isRecord(value) || value.jsonrpc !== '2.0' || value.id !== id || 'error' in value || !Object.hasOwn(value, 'result')) {
    throw new Error('Invalid JSON-RPC reply');
  }
  return value.result;
}

/** One RPC response, including SSE with notifications preceding the reply. */
async function read(response: Response, signal: AbortSignal, id?: string): Promise<unknown> {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const sse = type === 'text/event-stream' && id !== undefined;
  if (!response.ok || !response.body || (!sse && type !== 'application/json' && !type.endsWith('+json')) ||
      Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Invalid remote response');
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      bytes += value?.byteLength ?? 0;
      if (bytes > maxBytes) throw new Error('Remote response is too large');
      text += decoder.decode(value, { stream: !done });
      if (sse) {
        if (done) text += '\n\n';
        for (;;) {
          const end = text.search(/[\r\n]/);
          if (end < 0 || (!done && text[end] === '\r' && end === text.length - 1)) break;
          const line = text.slice(0, end);
          text = text.slice(end + (text.startsWith('\r\n', end) ? 2 : 1));
          if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          if (!line && data.length) {
            const payload = data.join('\n');
            data = [];
            if (!payload) continue;
            const message: unknown = JSON.parse(payload);
            if (isRecord(message) && message.id === id) return envelope(message, id);
          }
        }
      }
      if (done) break;
    }
    if (sse) throw new Error('Stream closed before the result');
    const body: unknown = JSON.parse(text);
    return id === undefined ? body : envelope(body, id);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export async function rpc(source: FederationSource, method: string, params: unknown, options: Exchange = {}) {
  return timed(source, method, options.signal, async signal => {
    const id = crypto.randomUUID();
    const response = await request(source, source.url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: options.notification ? undefined : id, method, params }),
    }, signal);
    if (options.notification) {
      await response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error('Remote notification rejected');
      return { result: undefined, headers: response.headers };
    }
    return { result: await read(response, signal, id), headers: response.headers };
  });
}

export async function getCard(source: FederationSource, url: string, headers: Record<string, string> = {}) {
  return timed(source, 'card', undefined, async signal => read(await request(source, url, {
    method: 'GET', headers: { accept: 'application/json', ...headers },
  }, signal), signal));
}

export async function closeSession(source: FederationSource, headers: Record<string, string>): Promise<void> {
  await timed(source, 'close', undefined, async signal => {
    const response = await request(source, source.url, { method: 'DELETE', headers }, signal);
    await response.body?.cancel();
    if (!response.ok && response.status !== 404 && response.status !== 405) throw new Error('Session close rejected');
  }, Math.min(source.timeoutMs ?? 10000, 1500)).catch(() => {});
}
