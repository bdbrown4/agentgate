import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { importOpenApiTools, type OpenApiDocument } from '../src/importers/openapi.ts';
import type { ToolContext } from '../src/types.ts';

const ctx = (headers: Record<string, string> = {}): ToolContext => ({
  principal: { id: 'key:abc', name: 'ben', scopes: [], anonymous: false },
  request: new Request('http://localhost/mcp', { headers }),
  signal: new AbortController().signal,
});

const fakeFetch = () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response('upstream says hi', { status: 200 });
  };
  return { calls, fetch };
};

const doc: OpenApiDocument = {
  openapi: '3.0.3',
  info: { title: 'Pet Shop', version: '1.0.0' },
  servers: [{ url: 'https://pets.example/api' }],
  paths: {
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        summary: 'Fetch one pet',
        parameters: [
          { name: 'petId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'verbose', in: 'query', schema: { type: 'boolean' } },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/pets': {
      post: {
        operationId: 'createPet',
        summary: 'Create a pet',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        },
        responses: { '201': { description: 'created' } },
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        properties: { name: { type: 'string' }, tag: { type: 'string' } },
        required: ['name'],
      },
    },
  },
};

test('a GET operation becomes a tool with path and query parameters', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc, fetch });
  assert.equal(tool.name, 'getPet');
  assert.equal(tool.description, 'Fetch one pet');
  const schema = tool.inputSchema as { type: string; properties: Record<string, unknown>; required: string[] };
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties).sort(), ['petId', 'verbose']);
  assert.deepEqual(schema.required, ['petId']);

  const result = await tool.handler({ petId: 'rex 1', verbose: true }, ctx());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://pets.example/api/pets/rex%201?verbose=true');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(result.content[0].text, 'upstream says hi');
});

test('a POST operation puts the JSON request body under body', async () => {
  const { calls, fetch } = fakeFetch();
  const tools = importOpenApiTools({ document: doc, fetch });
  const tool = tools.find((candidate) => candidate.name === 'createPet')!;
  const schema = tool.inputSchema as { properties: Record<string, unknown>; required: readonly string[] };
  assert.ok('body' in schema.properties);
  assert.deepEqual(schema.required, ['body']);

  await tool.handler({ body: { name: 'Rex', tag: 'dog' } }, ctx());
  assert.equal(calls[0].url, 'https://pets.example/api/pets');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal((calls[0].init.headers as Record<string, string>)['content-type'], 'application/json');
  assert.equal(calls[0].init.body, JSON.stringify({ name: 'Rex', tag: 'dog' }));
});

test('the caller\'s own token is never forwarded upstream', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc, fetch });
  await tool.handler({ petId: 'rex' }, ctx({ authorization: 'Bearer the-agent-token', cookie: 'session=1' }));
  const headers = (calls[0].init.headers ?? {}) as Record<string, string>;
  assert.equal(headers.authorization, undefined);
  assert.equal(headers.cookie, undefined);
});

test('configured headers are sent - that is the only way upstream auth happens', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc, fetch, headers: () => ({ authorization: 'Bearer upstream-key' }) });
  await tool.handler({ petId: 'rex' }, ctx({ authorization: 'Bearer the-agent-token' }));
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer upstream-key');
});

test('$refs are inlined into the tool schema', async () => {
  const tools = importOpenApiTools({ document: doc, fetch: fakeFetch().fetch });
  const create = tools.find((candidate) => candidate.name === 'createPet')!;
  const text = JSON.stringify(create.inputSchema);
  assert.ok(!text.includes('$ref'), `schema still has a $ref: ${text}`);
  assert.match(text, /"name"/);
});

test('naming: operationId wins, otherwise method and path are slugged', () => {
  const anon: OpenApiDocument = {
    openapi: '3.0.3',
    paths: { '/orders/{id}/items': { get: { responses: {} } } },
  };
  const [tool] = importOpenApiTools({ document: anon });
  assert.equal(tool.name, 'get_orders_id_items');
});

test('filter picks which operations to import', () => {
  const tools = importOpenApiTools({ document: doc, filter: ({ method }) => method === 'post' });
  assert.deepEqual(tools.map((tool) => tool.name), ['createPet']);
});

test('a baseUrl override replaces the document server', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc, fetch, baseUrl: 'http://localhost:9999' });
  await tool.handler({ petId: 'rex' }, ctx());
  assert.equal(calls[0].url, 'http://localhost:9999/pets/rex');
});

test('declared authorization headers are skipped unless opted in', () => {
  const withAuthParam: OpenApiDocument = {
    openapi: '3.0.3',
    paths: {
      '/me': { get: { operationId: 'me', parameters: [{ name: 'Authorization', in: 'header', schema: { type: 'string' } }, { name: 'x-trace', in: 'header', schema: { type: 'string' } }] } },
    },
  };
  const [safe] = importOpenApiTools({ document: withAuthParam });
  assert.deepEqual(Object.keys((safe.inputSchema as { properties: Record<string, unknown> }).properties), ['x-trace']);
  const [optIn] = importOpenApiTools({ document: withAuthParam, includeSensitiveHeaders: true });
  assert.deepEqual(Object.keys((optIn.inputSchema as { properties: Record<string, unknown> }).properties).sort(), ['Authorization', 'x-trace']);
});

test('a failing upstream response is an error result, not a throw', async () => {
  const fetch = async () => new Response('nope', { status: 404 });
  const [tool] = importOpenApiTools({ document: doc, fetch });
  const result = await tool.handler({ petId: 'missing' }, ctx());
  assert.equal((result as { isError?: boolean }).isError, true);
  assert.match((result.content[0] as { text?: string }).text ?? '', /404/);
});

test('two operations that produce the same tool name fail loudly', () => {
  const clash: OpenApiDocument = {
    openapi: '3.0.3',
    paths: {
      '/a': { get: { operationId: 'same', responses: {} } },
      '/b': { get: { operationId: 'same', responses: {} } },
    },
  };
  assert.throws(() => importOpenApiTools({ document: clash }), /duplicate tool name/i);
});

test('the importer can assign scopes per operation, so imported tools fit an explicit access policy', async () => {
  const { calls: _calls, fetch } = fakeFetch();
  const tools = importOpenApiTools({
    document: doc,
    fetch,
    filter: (op) => op.operationId === 'getPet',
    scopes: (op) => (op.method === 'get' ? ['pets:read'] : ['pets:write']),
  });
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0].scopes, ['pets:read']);
});

test('OpenAPI imports require an explicit decision for each operation at gateway registration', () => {
  const site = { name: 'Pet Shop', url: 'https://pets.example' };
  const unclassified = importOpenApiTools({ document: doc });
  assert.throws(
    () => createAgentGateway({ site, mcp: { tools: unclassified } }),
    { name: 'ConfigurationError', message: /getPet.*no access policy/ },
  );
  const onlyReads = importOpenApiTools({ document: doc, public: op => op.method === 'get' });
  assert.equal(onlyReads[0].public, true);
  assert.equal(onlyReads[1].public, undefined);
  assert.throws(
    () => createAgentGateway({ site, mcp: { tools: onlyReads } }),
    { name: 'ConfigurationError', message: /createPet.*no access policy/ },
  );
});

test('OpenAPI scopes take precedence over public access and are evaluated once per operation', () => {
  const seen: string[] = [];
  const tools = importOpenApiTools({
    document: doc,
    public: () => true,
    scopes: op => {
      seen.push(`${op.method} ${op.path} ${op.operationId}`);
      return op.method === 'post' ? ['pets:write'] : [];
    },
  });
  assert.equal(tools[0].public, true);
  assert.equal(tools[1].public, undefined);
  assert.deepEqual(tools[1].scopes, ['pets:write']);
  const gateway = createAgentGateway({
    site: { name: 'Pet Shop', url: 'https://pets.example' },
    auth: { keys: [{ key: 'fixture', scopes: ['pets:write'] }] },
    mcp: { tools },
  });
  const guest = { id: 'guest', name: 'Guest', scopes: [], anonymous: true };
  const keeper = { id: 'keeper', name: 'Keeper', scopes: ['pets:write'], anonymous: false };
  assert.deepEqual(gateway.visibleTools(guest).map(t => t.name), ['getPet']);
  assert.deepEqual(gateway.visibleTools(keeper).map(t => t.name), ['getPet', 'createPet']);
  assert.deepEqual(seen, ['get /pets/{petId} getPet', 'post /pets createPet']);
});

test('host-configured headers win over document-declared header parameters', async () => {
  const { calls, fetch } = fakeFetch();
  const tools = importOpenApiTools({
    document: {
      openapi: '3.0.3',
      paths: {
        '/things': {
          get: {
            operationId: 'listThings',
            parameters: [{ name: 'x-api-key', in: 'header', schema: { type: 'string' } }],
          },
        },
      },
    },
    headers: { 'x-api-key': 'host-secret' },
    fetch,
  });
  await tools[0]!.handler({ 'x-api-key': 'agent-chosen' }, ctx());
  assert.equal((calls[0]!.init.headers as Record<string, string>)['x-api-key'], 'host-secret');
});

test('a path parameter cannot walk the upstream path with .. segments', async () => {
  const { fetch } = fakeFetch();
  const tools = importOpenApiTools({
    document: {
      openapi: '3.0.3',
      servers: [{ url: 'https://pets.example/api' }],
      paths: { '/pets/{petId}': { get: { operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }] } } },
    },
    fetch,
  });
  await assert.rejects(async () => { await tools[0]!.handler({ petId: '../admin/keys' }, ctx()); }, /must not contain \. or \.\. segments/);
});
