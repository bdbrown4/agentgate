// Local staging uses a real HTTP server with the same Fetch handler as production.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { writeWebResponse } from '../../sdks/typescript/src/adapters/node.ts';
import { createCatalogService } from './service.ts';

const port = Number(process.env.PORT ?? 8791);
const origin = 'http://127.0.0.1:' + port;
const serve = createCatalogService(origin);
const server = createServer({ requestTimeout: 12_000, headersTimeout: 10_000 }, async (req, res) => {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  try {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const init: RequestInit & { duplex: 'half' } = {
      method: req.method, headers, duplex: 'half', signal: controller.signal,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req) as ReadableStream<Uint8Array>,
    };
    const response = await serve(new Request(origin + req.url, init), req.socket.remoteAddress);
    await writeWebResponse(response, res);
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log('Catalog listening on ' + origin));
