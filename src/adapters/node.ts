import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentGateway } from '../gateway.ts';

/** Convert a Node request stream into a Fetch Request. */
export interface NodeAdapterOptions {
  /**
   * Honor x-forwarded-proto / x-forwarded-host. Off by default: those headers
   * are client-controlled unless a proxy you run sets them, so the request
   * URL keeps the connection's own scheme and Host.
   */
  trustProxy?: boolean;
}

export async function toWebRequest(req: IncomingMessage, options: NodeAdapterOptions = {}): Promise<Request> {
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
  const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
  return new Request(url, {
    method,
    headers,
    body: body ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) : undefined,
  });
}

const MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  // Not `for await`: breaking out of an async iterator destroys the stream,
  // and we want the socket alive so nodeHandler can still answer 413.
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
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
      if (size > max) {
        req.pause();
        settle(() => reject(new BodyTooLarge(`Request body exceeds ${max} bytes`)));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onError = (err: Error) => settle(() => reject(err));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** Write a Fetch Response back to the Node response stream, streaming the body. */
export async function writeWebResponse(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  // A client disconnect must reach the gateway's stream so its cancel() runs.
  const onClose = () => void reader.cancel().catch(() => {});
  res.on('close', onClose);
  try {
    res.flushHeaders();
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

/** Drop-in handler for node:http createServer(). */
export function nodeHandler(gateway: AgentGateway, options: NodeAdapterOptions = {}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const response = await gateway.handle(await toWebRequest(req, options), { remoteAddress: req.socket.remoteAddress });
      await writeWebResponse(response, res);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        // Finish reading (discarding) so the client can complete its upload,
        // then answer - a response sent mid-upload just resets the socket.
        // Bounded so a hostile client cannot stream forever.
        let drained = 0;
        await new Promise<void>((resolve) => {
          const finish = () => {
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
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      const message = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error';
      res.end(JSON.stringify({ error: 'internal_error', message }));
    }
  };
}
