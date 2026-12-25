import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import type { StandardSchemaV1 } from '../src/types.ts';
import type { JsonSchema } from '../src/validate.ts';

// A minimal hand-rolled Standard Schema: validates a { name: string } object and
// trims the name, so we can tell the handler received the parsed output rather
// than the raw arguments. No dependency on Zod/Valibot/ArkType.
const nameSchema: StandardSchemaV1<unknown, { name: string }> = {
  '~standard': {
    version: 1,
    vendor: 'handmade',
    validate(value) {
      const name = (value as { name?: unknown } | null)?.name;
      if (typeof name !== 'string') return { issues: [{ message: 'Expected a string', path: ['name'] }] };
      return { value: { name: name.trim() } };
    },
  },
};

const asyncNumberSchema: StandardSchemaV1<unknown, number> = {
  '~standard': {
    version: 1,
    vendor: 'handmade-async',
    async validate(value) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return typeof value === 'number' ? { value } : { issues: [{ message: 'Expected a number' }] };
    },
  },
};

const gatewayWith = (mcp: Record<string, unknown> = {}) => createAgentGateway({
  site: { name: 'Schema Lab', url: 'https://schema.example' },
  mcp: {
    tools: [
      {
        name: 'greet',
        public: true,
        inputSchema: nameSchema,
        handler: async (args: { name: string }) => ({ content: [{ type: 'text', text: `hi ${args.name}` }] }),
      },
      {
        name: 'double',
        public: true,
        inputSchema: asyncNumberSchema,
        handler: async (n: number) => ({ content: [{ type: 'text', text: String(n * 2) }] }),
      },
    ],
    ...mcp,
  },
});

const rpc = (gateway: ReturnType<typeof gatewayWith>, body: unknown) =>
  gateway.handle(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  }));

const callTool = async (gateway: ReturnType<typeof gatewayWith>, name: string, args: unknown) => {
  const res = await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { res, body: await res.json() };
};

test('tools/list advertises a JSON Schema tool unchanged', async () => {
  const gateway = createAgentGateway({
    site: { name: 'Schema Lab', url: 'https://schema.example' },
    mcp: {
      tools: [{
        name: 'plain',
        public: true,
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } as JsonSchema & { type: 'object' },
        handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
      }],
    },
  });
  const body = await (await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.deepEqual(body.result.tools[0].inputSchema, { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });
});

test('tools/list converts a Standard Schema through the jsonSchema option', async () => {
  const gateway = gatewayWith({ jsonSchema: (schema: StandardSchemaV1) => ({ type: 'object', description: `via ${schema['~standard'].vendor}` }) });
  const body = await (await rpc(gateway, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.deepEqual(body.result.tools[0].inputSchema, { type: 'object', description: 'via handmade' });
  assert.deepEqual(body.result.tools[1].inputSchema, { type: 'object', description: 'via handmade-async' });
});

test('tools/list falls back to a permissive object schema without a converter', async () => {
  const body = await (await rpc(gatewayWith(), { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.deepEqual(body.result.tools[0].inputSchema, { type: 'object' });
});

test('tools/call validates through ~standard and hands the parsed output to the handler', async () => {
  const { res, body } = await callTool(gatewayWith(), 'greet', { name: '  Ben  ' });
  assert.equal(res.status, 200);
  assert.equal(body.result.content[0].text, 'hi Ben');
});

test('tools/call rejects arguments the Standard Schema refuses, with the issue and path', async () => {
  const { body } = await callTool(gatewayWith(), 'greet', { name: 42 });
  assert.ok(body.error, 'expected a JSON-RPC error');
  assert.match(body.error.message, /Expected a string/);
  assert.match(body.error.message, /name/);
});

test('an async Standard Schema validate is awaited', async () => {
  const ok = await callTool(gatewayWith(), 'double', 21);
  assert.equal(ok.body.result.content[0].text, '42');
  const bad = await callTool(gatewayWith(), 'double', 'nope');
  assert.match(bad.body.error.message, /Expected a number/);
});
