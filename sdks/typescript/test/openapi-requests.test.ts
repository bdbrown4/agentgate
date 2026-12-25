import assert from 'node:assert/strict';
import test from 'node:test';
import { importOpenApiTools, type OpenApiDocument } from '../src/importers/openapi.ts';
import type { ToolContext } from '../src/types.ts';
import { validateJsonSchema, type JsonSchema } from '../src/validate.ts';

const context: ToolContext = {
  request: new Request('https://shop.example/mcp'), signal: new AbortController().signal,
  principal: { id: 'reader', name: 'Reader', anonymous: false, scopes: [] },
};

function make(document: OpenApiDocument) {
  const sent: Request[] = [];
  const credentials: string[] = [];
  const [tool] = importOpenApiTools({
    document, baseUrl: 'https://catalog.example/api', includeSensitiveHeaders: true,
    upstreamAuth: { value: () => { credentials.push('issued'); return 'fixture'; } },
    fetch: async (url, init) => {
      sent.push(new Request(url, init));
      return new Response('ok');
    },
  });
  return { tool, sent, credentials };
}

const body = (schema: unknown) => ({ required: true, content: { 'application/json': { schema } } });
const post = (operation: unknown, components?: Record<string, unknown>, openapi = '3.1.0'): OpenApiDocument =>
  ({ openapi, components, paths: { '/orders': { post: operation } } });

test('JSON payloads preserve types, including strings that happen to contain JSON', async () => {
  const { tool, sent } = make(post({ requestBody: body({ properties: { title: { type: 'string' } } }) }));
  for (const value of ['{"title":"Tea"}', 'two loaves', null, false, 0, [2], { title: 'Tea' }]) {
    await tool.handler({ body: value }, context);
    const req = sent.pop()!;
    assert.equal(req.headers.get('content-type'), 'application/json');
    assert.deepEqual(await req.json(), value);
  }
});

test('request media selection prefers JSON, preserves declared +json and excludes unsupported encodings', async () => {
  const media = 'application/merge-patch+json; charset=UTF-8';
  for (const type of [media, 'application/json']) {
    const content = { 'text/plain': {}, [media]: {}, [type]: {} };
    const { tool, sent } = make(post({ requestBody: { content } }));
    await tool.handler({ body: { title: 'Tea' } }, context);
    assert.equal(sent[0].headers.get('content-type'), type);
  }
  for (const type of ['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded',
    'application/+json', 'application/*+json', 'application/json; charset=latin-1', 'application/json\n']) {
    assert.throws(() => make(post({ requestBody: { content: { [type]: {} } } })), /JSON/);
  }
});

test('GET tools never advertise a body the Fetch transport cannot send', async () => {
  for (const openapi of ['3.0.3', '3.1.0']) {
    const { tool, sent } = make({ openapi, paths: { '/products': { get: {
      requestBody: body({ type: 'object' }), parameters: [{ name: 'q', in: 'query', required: true }],
    } } } });
    assert.deepEqual(tool.inputSchema.properties, { q: { type: 'string' } });
    assert.deepEqual(tool.inputSchema.required, ['q']);
    await tool.handler({ q: 'tea', body: { ignored: true } }, context);
    assert.equal(sent[0].url, 'https://catalog.example/api/products?q=tea');
    assert.equal(sent[0].body, null);
    assert.equal(sent[0].headers.has('content-type'), false);
  }
});

test('percent-encoded declarations and boolean component schemas resolve, literals remain untouched', async () => {
  const example = { $ref: '#/literal' };
  const document = post({
    parameters: [{ $ref: '#/components/parameters/%7Bid%7D' },
      { in: 'query', name: 'never', schema: { $ref: '#/components/schemas/Denied' } }],
    requestBody: { $ref: '#%2Fcomponents/requestBodies/Items~1Batch~0' },
  }, {
    parameters: { '{id}': { in: 'query', name: 'id', required: true, schema: { $ref: '#/components/schemas/Any' } } },
    schemas: { Any: true, Denied: false },
    requestBodies: { 'Items/Batch~': body({ type: 'object', example }) },
  });
  const before = structuredClone(document);
  const { tool, sent } = make(document);
  assert.deepEqual(document, before);
  assert.deepEqual(tool.inputSchema.properties, { id: true, never: false, body: { type: 'object', example } });
  assert.deepEqual(tool.inputSchema.required, ['id', 'body']);
  assert.ok(validateJsonSchema(tool.inputSchema, { id: 1, never: null, body: {} }));
  await tool.handler({ id: 'one', body: { title: 'Tea' } }, context);
  assert.equal(sent[0].url, 'https://catalog.example/api/orders?id=one');
  assert.deepEqual(await sent[0].json(), { title: 'Tea' });
});

test('unsupported or unresolved operations stop import instead of dropping inputs', () => {
  assert.throws(() => make({ swagger: '2.0', paths: {} }), /Swagger 2.0/);
  for (const op of [
    { parameters: [{ name: 'size', in: 'formData' }] },
    { parameters: [{ $ref: '#/missing' }] },
    { requestBody: { $ref: '#/missing' } },
    { requestBody: body({ $ref: '#/missing' }) },
    { requestBody: { $ref: 'https://external.example/body' } },
    { requestBody: body({ $ref: '#/components/%zz' }) },
    { requestBody: body({ $ref: '#/components/wrong~2key' }) },
    { parameters: [{ name: 'id', in: 'header' }, { name: 'id', in: 'query' }] },
    { parameters: [{ name: 'body', in: 'query' }], requestBody: body(true) },
    { parameters: [{ name: 'X Field', in: 'header' }] },
    { parameters: [{ name: 'id', in: 'query', required: 'no' }] },
    { parameters: [{ name: 'id', in: 'query', schema: { allOf: [{ type: 'object' }] } }] },
    { requestBody: { ...body({}), required: 'yes' } },
  ]) assert.throws(() => make(post(op)), /OpenAPI/);
  const ref = { $ref: '#/components/loop' };
  assert.throws(() => make(post({ requestBody: ref }, { loop: ref })), /Cyclic/);
});

test('3.1 keeps both schema constraints on a $ref while 3.0 uses only the target', () => {
  for (const version of ['3.0.3', '3.1.1']) {
    const field = { $ref: '#/components/weight', minimum: 3, maximum: 30 };
    const { tool } = make(post({ requestBody: body(field) }, { weight: { type: 'integer', minimum: 1, maximum: 10 } }, version));
    assert.ok(validateJsonSchema(tool.inputSchema, { body: 11 }));
    assert.equal(validateJsonSchema(tool.inputSchema, { body: 5 }), null);
    assert.equal(!!validateJsonSchema(tool.inputSchema, { body: 2 }), version === '3.1.1');
  }
});

test('server-owned fields stay out of nested requests even with open additional properties and direct calls', async () => {
  for (const additionalProperties of [false, true]) {
    const doc = post({ requestBody: body({ type: 'array', items: {
      $ref: '#/components/entry', required: ['id', 'name'],
    } }) }, { entry: { type: 'object', additionalProperties, properties: {
      id: { readOnly: true }, name: { type: 'string' },
    } } });
    const before = structuredClone(doc);
    const { tool, sent, credentials } = make(doc);
    assert.deepEqual(doc, before);
    const list = tool.inputSchema.properties!.body as JsonSchema;
    const [item, sibling] = (list.items as JsonSchema).allOf! as JsonSchema[];
    assert.deepEqual(item.properties, { name: { type: 'string' } });
    assert.deepEqual(sibling.required, ['name']);
    const valid = { body: [{ name: 'Tea' }] };
    assert.equal(validateJsonSchema(tool.inputSchema, valid), null);
    const invalid = { body: [{ name: 'Tea', id: null }] };
    assert.ok(validateJsonSchema(tool.inputSchema, invalid));
    await assert.rejects(async () => tool.handler(invalid, context), /read-only/);
    assert.equal(credentials.length, 0);
    await tool.handler(valid, context);
    assert.equal(sent.length, 1);
    assert.deepEqual(await sent[0].json(), valid.body);
  }
});

test('skip caller-controlled transport headers and decline unsafe numeric IDs before resolving credentials', async () => {
  const reserved = ['Host', 'Transfer-Encoding', 'CONNECTION', 'Content-Type', 'Content-Length', 'Content-Encoding'];
  const { tool, sent, credentials } = make({ paths: { '/orders/{id}': { get: { parameters: [
    { name: 'id', in: 'path' }, { name: 'cursor', in: 'query' }, { name: 'X-ID', in: 'header' },
    ...reserved.map(name => ({ name, in: 'header' })),
  ] } } } });
  for (const key of reserved) assert.equal(Object.hasOwn(tool.inputSchema.properties!, key), false);
  const n = Number.MAX_SAFE_INTEGER + 1;
  for (const params of [{ id: n }, { id: 'a', cursor: n }, { id: 'a', cursor: [1, -n] }, { id: 'a', 'X-ID': n }]) {
    await assert.rejects(async () => tool.handler(params, context), /safe range/);
  }
  assert.equal(credentials.length, 0);
  await tool.handler({ id: '123456789012345678', Host: 'ignored.example', 'X-ID': Number.MAX_SAFE_INTEGER }, context);
  assert.equal(sent[0].url, 'https://catalog.example/api/orders/123456789012345678');
  assert.equal(sent[0].headers.get('X-ID'), String(Number.MAX_SAFE_INTEGER));
  assert.equal(sent[0].headers.has('Host'), false);
});
