import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as V1Transport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Client as V2Client, StreamableHTTPClientTransport as V2Transport } from '@modelcontextprotocol/client';
import { createAgentGateway, nodeHandler } from '../src/index.ts';

const summary = { title: 'Pan loaf', priceCents: 800 };
const product = { ...summary, image: 'https://cdn.example/full-only.png' };
const info = { name: 'compact-interop', version: '1.0.0' };

for (const line of ['v1', 'v2']) {
  test(`official MCP ${line} client discovers and validates full and compact results over HTTP`, async () => {
    const calls: unknown[] = [];
    const gateway = createAgentGateway({
      site: { name: 'Bakery', url: 'https://bakery.example' },
      mcp: {
        instructions: 'Confirm pickup dates.',
        tools: [{
          name: 'get_product', public: true, description: 'Look up a loaf.', annotations: { readOnlyHint: true },
          inputSchema: {
            type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
          },
          outputSchema: {
            type: 'object', required: ['title', 'priceCents', 'image'], additionalProperties: false,
            properties: {
              title: { type: 'string' }, priceCents: { type: 'integer' },
              image: { type: 'string', 'x-agentgate-compact': 'omit' },
            },
          },
          handler(args: { id: string }) {
            calls.push(args);
            const data = args.id === 'broken' ? { ...product, image: 42 } : product;
            return {
              structuredContent: data,
              content: [
                { type: 'text', text: JSON.stringify(data) },
                { type: 'image', mimeType: 'image/png', data: 'YWJj' },
              ],
            };
          },
        }],
      },
    });
    const server = createServer(nodeHandler(gateway));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const client = line === 'v1' ? new V1Client(info) : new V2Client(info, { versionNegotiation: { mode: 'auto' } });
    try {
      let instructions;
      if (client instanceof V1Client) {
        const transport = new V1Transport(url);
        await client.connect(transport);
        assert.equal(transport.protocolVersion, '2025-11-25');
        instructions = client.getInstructions();
      } else {
        await client.connect(new V2Transport(url));
        assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
        instructions = (await client.discover()).instructions;
      }
      assert.match(instructions ?? '', /Confirm pickup dates\.[\s\S]*get_product.*responseMode.*compact/);
      const [tool] = (await client.listTools()).tools;
      assert.equal(tool.name, 'get_product');
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.match(tool.description ?? '', /Look up a loaf\..*responseMode.*compact/);
      assert.ok(tool.outputSchema);
      const ajv = new Ajv2020({ strict: true });
      const input = ajv.compile(tool.inputSchema);
      const output = ajv.compile(tool.outputSchema);
      const args = { id: 'loaf' };
      const compactArgs = { ...args, responseMode: 'compact' };
      const badArgs = { ...args, responseMode: 'tiny' };
      assert.ok(input(args) && input(compactArgs));
      assert.equal(input(badArgs), false);
      assert.equal(input({ responseMode: 'compact' }), false);

      const call = (args: Record<string, unknown>) => client.callTool({ name: tool.name, arguments: args });
      const full = await call(args);
      assert.deepEqual(full.structuredContent, product);
      assert.match(JSON.stringify(full.content), /full-only/);
      const compact = await call(compactArgs);
      assert.deepEqual(compact.structuredContent, summary);
      assert.deepEqual(compact.content, [{ type: 'text', text: JSON.stringify(summary) }]);
      assert.doesNotMatch(JSON.stringify(compact), /full-only/);
      assert.ok(output(full.structuredContent) && output(compact.structuredContent));
      assert.equal(output({ title: 'Missing price' }), false);

      await assert.rejects(call(badArgs), /responseMode/);
      assert.deepEqual(calls, [args, args]);
      // Invalid full data must fail even when the invalid field would be omitted.
      const broken = await call({ ...compactArgs, id: 'broken' });
      assert.equal(broken.isError, true);
      assert.equal(broken.structuredContent, undefined);
      assert.match(JSON.stringify(broken.content), /output schema/);
    } finally {
      await client.close().catch(() => {});
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
