import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type RequestListener } from 'node:http';
import { createAgentGateway } from '../src/gateway.ts';
import { nodeHandler, toWebRequest, writeWebResponse } from '../src/adapters/node.ts';
import { expressMiddleware } from '../src/adapters/express.ts';
import type { AuditEvent } from '../src/types.ts';

const site = { name: 'Fixture', url: 'https://fixture.example' };
async function server(handler: RequestListener, run: (url: string) => Promise<void>) {
  const listener = createServer(handler);
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const endpoint = listener.address() as { port: number };
  try { await run('http://127.0.0.1:' + endpoint.port); }
  finally {
    listener.closeAllConnections();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
}

for (const adapt of [nodeHandler, expressMiddleware]) {
  test(adapt.name + ' notifies a running JSON tool on disconnect', { timeout: 5000 }, async () => {
    let started!: () => void, aborted!: () => void;
    const begin = new Promise<void>(resolve => { started = resolve; });
    const stop = new Promise<void>(resolve => { aborted = resolve; });
    const audit: AuditEvent[] = [];
    const g = createAgentGateway({ site, onEvent: e => audit.push(e), mcp: { tools: [{
      name: 'wait', public: true, description: 'Wait', inputSchema: { type: 'object' },
      handler: async (_, ctx) => {
        ctx.signal.addEventListener('abort', () => aborted(), { once: true });
        started();
        await stop;
        return { content: [] };
      },
    }] } });
    await server(adapt(g), async url => {
      const req = request(url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' } });
      req.on('error', () => {});
      req.end(JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'wait' } }));
      await begin;
      req.destroy();
      await stop;
      assert.deepEqual(audit.filter(e => e.type === 'tool_call').map(e => [e.ok, e.cancelled]), [[false, true]]);
    });
  });

  test(adapt.name + ' times out incomplete uploads and preserves response header bytes', { timeout: 5000 }, async () => {
    const g = createAgentGateway({ site });
    g.route('GET', '/data', () => new Response('food', { headers: { 'www-authenticate': 'Basic realm="café"' } }));
    await server(adapt(g, { requestBodyTimeoutMs: 60 }), async url => {
      await new Promise<void>((resolve, reject) => {
        const req = request(url + '/mcp', { method: 'POST' }, res => {
          res.resume();
          if (res.statusCode !== 408) reject(new Error('Expected 408, got ' + res.statusCode));
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.write('[');
      });
      const res = await fetch(url + '/data');
      assert.equal(res.headers.get('www-authenticate'), 'Basic realm="café"');
      assert.equal(await res.text(), 'food');
    });
  });
}

test('streamBody passes headers to the receiver before EOF and supports early refusal', { timeout: 5000 }, async () => {
  await server(async (req, res) => {
    const web = await toWebRequest(req, { streamBody: true });
    if (web.url.endsWith('/check')) {
      res.setHeader('connection', 'close');
      await web.body!.cancel();
      await writeWebResponse(new Response(null, { status: 403 }), res);
      return;
    }
    await writeWebResponse(new Response(await web.text()), res);
  }, async url => {
    await new Promise<void>((resolve, reject) => {
      const req = request(url + '/check', { method: 'POST' }, res => {
        res.resume();
        if (res.statusCode !== 403) reject(new Error('Expected 403'));
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.write('[');
    });
    const body = 'b'.repeat(128 * 1024);
    assert.equal(await (await fetch(url + '/echo', { method: 'POST', body })).text(), body);
  });
});
