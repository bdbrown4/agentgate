import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { nodeHandler } from '../src/index.ts';
import { gateway } from '../../../demo/config.ts';
import { createAgentGateway } from '../src/gateway.ts';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from '@a2a-js/sdk/client';

/**
 * I1: protocol journeys driven by the official MCP TypeScript SDK
 * (@modelcontextprotocol/sdk), not by this repository's own test client.
 * The SDK is a dev-only dependency; the package itself stays dependency-free.
 */

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('the official MCP SDK client completes the catalog journey', async () => {
  const app = await serve(nodeHandler(gateway));
  const transport = new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`));
  const client = new Client({ name: 'independent-mcp-sdk', version: '1.0.0' });
  try {
    await client.connect(transport);

    const list = await client.listTools();
    const names = list.tools.map((t) => t.name);
    assert.ok(names.includes('search_products'), 'the SDK sees the public catalog tool');
    assert.ok(!names.includes('create_quote'), 'anonymous discovery hides scoped tools');

    const search = await client.callTool({ name: 'search_products', arguments: { query: 'salt' } });
    const text = (search.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
    assert.match(text, /Kosher Salt/);
  } finally {
    await client.close().catch(() => {});
    await app.close();
  }
});

test('the official MCP SDK client with an API key completes the quote journey', async () => {
  const app = await serve(nodeHandler(gateway));
  const transport = new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
    requestInit: { headers: { 'x-api-key': 'demo-key' } },
  });
  const client = new Client({ name: 'independent-mcp-sdk', version: '1.0.0' });
  try {
    await client.connect(transport);

    const list = await client.listTools();
    assert.ok(list.tools.some((t) => t.name === 'create_quote'), 'an authenticated caller sees the scoped tool');

    const quote = await client.callTool({ name: 'create_quote', arguments: { items: [{ id: 'salt', qty: 2 }] } });
    const text = (quote.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
    assert.match(text, /quote/i);
  } finally {
    await client.close().catch(() => {});
    await app.close();
  }
});

test('the official A2A SDK client (legacy compat) completes send and get journeys', async () => {
  let app2a: ReturnType<typeof createAgentGateway> | undefined;
  const app = await serve((req, res) => nodeHandler(app2a!)(req, res));
  app2a = createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: app.url },
    a2a: {
      onMessage: (message) => ({
        kind: 'task',
        id: 'task-independent-1',
        contextId: 'ctx-1',
        status: { state: 'completed', timestamp: new Date().toISOString() },
        history: [message as never],
        artifacts: [],
      }),
    },
  });
  try {
    const factory = new ClientFactory({
      transports: [new JsonRpcTransportFactory({ legacyCompat: { enabled: true } })],
      cardResolver: new DefaultAgentCardResolver({ legacyCompat: { enabled: true } }),
    });
    // The legacy card lives at the pre-1.0 path; the modern path negotiates 1.0.
    const legacyCard = await new DefaultAgentCardResolver({ legacyCompat: { enabled: true } }).resolve(app.url, '/.well-known/agent.json');
    const client = await factory.createFromAgentCard(legacyCard);
    assert.equal(client.protocolVersion, '0.3', 'the gateway is consumed through the supported legacy path');

    // The legacy client returns the 0.3 payloads as plain objects.
    const sent = (await client.sendMessage({
      tenant: '',
      message: { messageId: 'm-1', role: 'user', parts: [{ content: { $case: 'text', value: 'hi' } }] },
    } as never)) as unknown as { id: string; status?: unknown };
    assert.equal(sent.id, 'task-independent-1');
    assert.ok(sent.status, 'the send result is the task');

    const task = (await client.getTask({ id: 'task-independent-1', tenant: '' })) as unknown as { id: string; status?: unknown };
    assert.equal(task.id, 'task-independent-1');
    assert.ok(task.status, 'tasks/get returns the stored task');
  } finally {
    await app.close();
  }
});

test('a 1.x A2A-Version header is served in the 1.0 wire format', async () => {
  const res = await gateway.handle(new Request('http://localhost/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {} }),
  }));
  const body = await res.json() as { error?: { code: number; message: string } };
  // No handler on this gateway: a 1.x request is understood (not rejected for its version).
  assert.equal(body.error?.code, -32602);
  assert.match(body.error?.message ?? '', /parts is required/);
});

test('the official A2A SDK client (1.x) negotiates 1.0 and completes send, stream and get journeys', async () => {
  let app2a: ReturnType<typeof createAgentGateway> | undefined;
  const app = await serve((req, res) => nodeHandler(app2a!)(req, res));
  app2a = createAgentGateway({
    site: { name: 'Mentor Kitchen Supply', url: app.url },
    a2a: {
      onMessage: (message) => ({
        kind: 'task',
        id: 'task-v1-1',
        contextId: 'ctx-v1',
        status: { state: 'working', timestamp: new Date().toISOString() },
        history: [message as never],
        artifacts: [],
      }),
    },
  });
  try {
    const factory = new ClientFactory({
      transports: [new JsonRpcTransportFactory()],
      cardResolver: new DefaultAgentCardResolver(),
    });
    const client = await factory.createFromUrl(app.url);
    assert.equal(client.protocolVersion, '1.0', 'the card advertises the 1.0 interface first');

    const request = { tenant: '', message: { messageId: 'm-v1', role: 1, parts: [{ content: { $case: 'text', value: 'hi' } }] } };
    const sent = (await client.sendMessage(request as never)) as unknown as { id: string; status: { state: number } };
    assert.equal(sent.id, 'task-v1-1');
    assert.equal(sent.status.state, 2, 'TASK_STATE_WORKING comes back as the proto enum');

    const task = (await client.getTask({ id: 'task-v1-1', tenant: '' } as never)) as unknown as { id: string; history: { parts: { content: unknown }[] }[] };
    assert.equal(task.id, 'task-v1-1');
    assert.deepEqual(task.history[0].parts[0].content, { $case: 'text', value: 'hi' }, 'parts round-trip through the 1.0 oneof');

    const events: unknown[] = [];
    for await (const event of client.sendMessageStream(request as never)) events.push(event);
    assert.ok(events.length >= 1, 'the 1.0 stream yields at least one StreamResponse');
    const first = events[0] as { payload?: { $case?: string } };
    assert.equal(first.payload?.$case, 'task', 'the stream starts with the task event');
  } finally {
    await app.close();
  }
});
