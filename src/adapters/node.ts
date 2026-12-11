import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentGateway } from '../gateway.ts';

/** Convert a Node request stream into a Fetch Request. */
export async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const proto = header('x-forwarded-proto') ?? 'http';
  const host = header('host') ?? 'localhost';
  // Express rewrites req.url when mounted under a prefix; originalUrl keeps
  // the path the gateway's basePath expects.
  const url = new URL(`${proto}://${host}${(req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/'}`);

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
  return new Request(url, {
    method,
    headers,
    body: body ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) : undefined,
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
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
      if (!res.write(Buffer.from(value))) await new Promise<void>((resolve) => res.once('drain', resolve));
    }
    res.end();
  } finally {
    res.off('close', onClose);
  }
}

/** Drop-in handler for node:http createServer(). */
export function nodeHandler(gateway: AgentGateway) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const response = await gateway.handle(await toWebRequest(req), { remoteAddress: req.socket.remoteAddress });
      await writeWebResponse(response, res);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      const message = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error';
      res.end(JSON.stringify({ error: 'internal_error', message }));
    }
  };
}
