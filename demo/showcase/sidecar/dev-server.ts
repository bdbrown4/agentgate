// Run the sidecar locally: a Node adapter that turns the worker's fetch
// handler into a real HTTP server.
//   SUBQ_API_KEY=... node --experimental-strip-types demo/showcase/sidecar/dev-server.ts
// or point SUBQ_BASE_URL at a stub to test the proxy without spending tokens.

import { createServer } from 'node:http';
import worker, { type Env } from './worker.ts';

const port = Number(process.env.PORT ?? 8791);

const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(`http://localhost:${port}${req.url ?? '/'}`, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
      body,
    });
    const response = await worker.fetch(request, process.env as Env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    }
    res.end();
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(port, () => {
  console.log(`chat sidecar on http://localhost:${port}`);
  console.log(`  key        ${process.env.SUBQ_API_KEY ? 'from SUBQ_API_KEY' : 'MISSING - set SUBQ_API_KEY'}`);
  console.log(`  upstream   ${process.env.SUBQ_BASE_URL ?? 'https://api.subq.ai/v1'}`);
});
