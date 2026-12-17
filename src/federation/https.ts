import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { addAbortSignal } from 'node:stream';
import { isPublicAddress, publicLookup } from '../public-https.ts';

export class FederationDestinationError extends Error {}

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
export function publicFederationRequest(target: URL, init: RequestInit & { headers: Headers; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { signal, method = 'GET', body } = init;
    signal.throwIfAborted();
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    // IP literals skip the connection's lookup callback.
    if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
        (isIP(hostname) && !isPublicAddress(hostname))) {
      throw new FederationDestinationError('Federation requires a public HTTPS destination');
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
        if (status >= 300 && status < 400) throw new FederationDestinationError('Federation redirects are disabled');
        const responseHeaders = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        }
        if (status === 204 || status === 205 || method === 'HEAD') {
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
