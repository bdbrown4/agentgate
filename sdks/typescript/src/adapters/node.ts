import type { IncomingMessage, ServerResponse } from 'node:http';
import { mergeVary } from '../markdown.ts';
import type { AgentGateway } from '../gateway.ts';

/** Convert a Node request stream into a Fetch Request. */
export interface NodeAdapterOptions {
  /**
   * Honor x-forwarded-proto / x-forwarded-host. Off by default: those headers
   * are client-controlled unless a proxy you run sets them, so the request
   * URL keeps the connection's own scheme and Host.
   */
  trustProxy?: boolean;
  /** Wall-clock limit for buffering an upload. Defaults to 30 seconds. */
  requestBodyTimeoutMs?: number;
}

/** Use streamBody only with a receiver that enforces its own size and time limits, such as UCP. */
export async function toWebRequest(req: IncomingMessage,
  options: NodeAdapterOptions & { signal?: AbortSignal; streamBody?: boolean } = {}): Promise<Request> {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const encrypted = Boolean((req.socket as { encrypted?: boolean }).encrypted);
  const proto = options.trustProxy ? header('x-forwarded-proto') ?? (encrypted ? 'https' : 'http') : encrypted ? 'https' : 'http';
  const host = options.trustProxy ? header('x-forwarded-host') ?? header('host') ?? 'localhost' : header('host') ?? 'localhost';
  // Express rewrites req.url when mounted under a prefix; originalUrl keeps
  // the path the gateway's basePath expects.
  const url = new URL(`${proto}://${host}${(req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/'}`);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  // Only a host that explicitly trusts its proxy uses the forwarded authority.
  // Keep the Fetch URL and Host consistent for downstream request checks.
  if (options.trustProxy && header('x-forwarded-host')) headers.set('host', host);

  const method = (req.method ?? 'GET').toUpperCase();
  const init = { method, headers, signal: options.signal };
  if (method === 'GET' || method === 'HEAD') return new Request(url, init);
  if (options.streamBody) {
    const streamInit: RequestInit & { duplex: 'half' } = { ...init, body: upload(req), duplex: 'half' };
    return new Request(url, streamInit);
  }
  const body = await readBody(req, options.requestBodyTimeoutMs);
  return new Request(url, {
    ...init, body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
  });
}

// Cancelling a request body must leave the socket writable for a 408 or 413.
function upload(req: IncomingMessage): ReadableStream<Uint8Array> {
  let detach: () => void;
  return new ReadableStream({
    start(controller) {
      const data = (value: Buffer | string) => {
        controller.enqueue(typeof value === 'string' ? Buffer.from(value) : value);
        if ((controller.desiredSize ?? 0) <= 0) req.pause();
      };
      const end = () => { detach(); controller.close(); };
      const fail = (error?: Error) => { detach(); controller.error(error ?? new Error('Upload interrupted')); };
      detach = () => {
        req.off('data', data);
        req.off('end', end);
        req.off('error', fail);
        req.off('close', fail);
      };
      if (req.readableEnded) return end();
      if (req.destroyed) return fail();
      req.pause();
      req.on('data', data);
      req.once('end', end);
      req.once('error', fail);
      req.once('close', fail);
    },
    pull() { req.resume(); },
    cancel() { req.pause(); detach(); },
  }, { highWaterMark: 0 });
}

const MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLarge extends Error {}
class UploadTimeout extends Error {}

async function readBody(req: IncomingMessage, timeoutMs = 30_000): Promise<Buffer> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Expected a positive requestBodyTimeoutMs within timer range');
  }
  // Not `for await`: breaking out of an async iterator destroys the stream,
  // and we want the socket alive so nodeHandler can still answer 413.
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(deadline);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        settle(() => reject(new BodyTooLarge(`Request body exceeds ${MAX_BODY_BYTES} bytes`)));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onError = (err: Error) => settle(() => reject(err));
    const onClose = () => onError(new Error('Upload interrupted'));
    const deadline = setTimeout(() => {
      req.pause();
      onError(new UploadTimeout());
    }, timeoutMs);
    if (req.readableEnded || req.destroyed) return onClose();
    req.on('close', onClose);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** Write a Fetch Response back to the Node response stream, streaming the body. */
export async function writeWebResponse(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name === 'vary') {
      res.setHeader(name, mergeVary(String(res.getHeader('vary') ?? ''), value.split(',').map((token) => token.trim())));
    } else if (name !== 'set-cookie') {
      res.setHeader(name, value);
    }
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.appendHeader('set-cookie', cookies);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  // A client disconnect must reach the gateway's stream so its cancel() runs.
  const onClose = () => void reader.cancel().catch(() => {});
  res.on('close', onClose);
  try {
    // An empty byte write flushes promptly and preserves the header octets
    // when Node relays an upstream Latin-1 response.
    res.write(Buffer.alloc(0));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        // Wait for the buffer to drain, but give up if the client goes away.
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
        if (res.destroyed) break;
      }
    }
    res.end();
  } finally {
    res.off('close', onClose);
  }
}

/** Share the transport lifetime across the Node and Express adapters. */
async function handleNodeRequest(gateway: AgentGateway, options: NodeAdapterOptions,
  req: IncomingMessage, res: ServerResponse): Promise<void> {
  const controller = new AbortController();
  const disconnect = () => { if (!res.writableFinished) controller.abort('disconnect'); };
  res.once('close', disconnect);
  try {
    const request = await toWebRequest(req, {
      trustProxy: options.trustProxy, requestBodyTimeoutMs: options.requestBodyTimeoutMs, signal: controller.signal,
    });
    if (res.destroyed || controller.signal.aborted) return;
    const response = await gateway.handle(request, { remoteAddress: req.socket.remoteAddress });
    if (res.destroyed || controller.signal.aborted) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    await writeWebResponse(response, res);
  } catch (err) {
    if (res.destroyed) return;
    if (!(err instanceof UploadTimeout)) throw err;
    res.writeHead(408, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: 'request_timeout' }));
  } finally {
    res.off('close', disconnect);
  }
}

/** Drop-in handler for node:http createServer(). */
export function nodeHandler(gateway: AgentGateway, options: NodeAdapterOptions = {}) {
  return async (req: IncomingMessage, res: ServerResponse, next?: (err: unknown) => void): Promise<void> => {
    try {
      await handleNodeRequest(gateway, options, req, res);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        // Finish reading (discarding) so the client can complete its upload,
        // then answer - a response sent mid-upload just resets the socket.
        // Bounded so a hostile client cannot stream forever.
        let drained = 0;
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(deadline);
            req.off('data', onData);
            req.off('end', finish);
            req.off('close', finish);
            resolve();
          };
          const onData = (chunk: Buffer) => {
            drained += chunk.length;
            if (drained > 64 * 1024 * 1024) {
              req.destroy();
              finish();
            }
          };
          const deadline = setTimeout(finish, 1000);
          if (req.destroyed || req.readableEnded) return finish();
          req.on('data', onData);
          req.on('end', finish);
          req.on('close', finish);
          req.resume();
        });
        res.statusCode = 413;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('connection', 'close');
        res.end(JSON.stringify({ error: 'payload_too_large', message: err.message }));
        return;
      }
      if (next) return next(err);
      console.error('AgentGate failed to handle Node request', err instanceof Error ? err.name : 'unknown');
      if (res.headersSent) { res.destroy(); return; }
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      const message = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error';
      res.end(JSON.stringify({ error: 'internal_error', message }));
    }
  };
}
