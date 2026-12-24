import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGateway } from '../src/gateway.ts';
import { importOpenApiTools, type OpenApiDocument } from '../src/importers/openapi.ts';
import { validateJsonSchema, type JsonSchema } from '../src/validate.ts';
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

test('3.0 imports normalize nullable and exclusive bounds throughout request schemas without mutating examples', () => {
  const example = { type: 'integer', nullable: true, exclusiveMinimum: true, minimum: 0 };
  const document: OpenApiDocument = {
    openapi: '3.0.3',
    components: { schemas: { Weight: { type: 'number', nullable: true, minimum: 0, exclusiveMinimum: true,
      maximum: 5, exclusiveMaximum: false } } },
    paths: { '/weights': { post: {
      parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', maximum: 3, exclusiveMaximum: true } }],
      requestBody: { required: true, content: { 'application/json': { schema: {
        type: 'object', example, properties: {
          weights: { type: 'array', items: { $ref: '#/components/schemas/Weight' } },
          nullable: { type: 'string', nullable: true },
          category: { type: 'string', nullable: true, enum: ['a'] },
          label: { allOf: [{ type: 'string', nullable: true }] },
        }, additionalProperties: { type: 'integer', nullable: true },
      } } } },
    } } },
  };
  const before = structuredClone(document);
  const [tool] = importOpenApiTools({ document });
  const schema = tool.inputSchema as JsonSchema;
  const body = schema.properties!.body as JsonSchema;
  assert.deepEqual(document, before);
  assert.deepEqual(body.example, example);
  assert.deepEqual(schema.properties!.limit, { type: 'integer', exclusiveMaximum: 3 });
  assert.deepEqual(body.properties!.nullable, { type: ['string', 'null'] });
  assert.deepEqual((body.properties!.weights as JsonSchema).items, { type: ['number', 'null'], exclusiveMinimum: 0, maximum: 5 });
  assert.equal(validateJsonSchema(schema, {
    limit: 2, body: { weights: [null, 5], nullable: null, category: 'a', label: null, extra: null },
  }), null);
  assert.match(validateJsonSchema(schema, { limit: 3, body: {} })!, /must be < 3/);
  assert.match(validateJsonSchema(schema, { body: { weights: [0] } })!, /must be > 0/);
  assert.match(validateJsonSchema(schema, { body: { weights: [6] } })!, /must be <= 5/);
  assert.match(validateJsonSchema(schema, { body: { category: null } })!, /must be one of/);
});

test('3.1 retains native numeric bounds and 3.0 rejects an exclusive bound with no value', () => {
  const operation = (openapi: string, schema: JsonSchema) => importOpenApiTools({ document: {
    openapi, paths: { '/t': { get: { parameters: [{ name: 'n', in: 'query', schema }] } } },
  } });
  const [tool] = operation('3.1.0', { type: 'integer', exclusiveMinimum: 0, nullable: true });
  const schema = tool.inputSchema as JsonSchema;
  assert.deepEqual(schema.properties!.n, { type: 'integer', exclusiveMinimum: 0, nullable: true });
  assert.equal(validateJsonSchema(schema, { n: 1 }), null);
  assert.match(validateJsonSchema(schema, { n: 0 })!, /must be > 0/);
  assert.match(validateJsonSchema(schema, { n: null })!, /expected integer/);
  assert.throws(() => operation('3.0.3', { type: 'integer', exclusiveMinimum: true }), /requires a numeric minimum/);
});

test('OpenAPI operation and schema copy is bounded and single-line while patterns remain enforced', () => {
  const [tool] = importOpenApiTools({ document: {
    openapi: '3.0.3',
    paths: { '/v': { get: {
      summary: 'Look\nup\tversion ' + 'v'.repeat(3000),
      parameters: [{ name: 'version', in: 'query', description: 'Release\r\nnumber', schema: {
        type: 'string', title: 'v'.repeat(500), pattern: '^v\\d+\\.?\\d*\\.?\\d*$',
      } }],
    } } },
  } });
  const schema = tool.inputSchema as JsonSchema;
  const param = schema.properties!.version as JsonSchema;
  assert.ok(tool.description!.length <= 2048);
  assert.match(tool.description!, /^Look up version /);
  assert.equal(param.description, 'Release number');
  assert.equal(param.title, 'v'.repeat(256));
  assert.equal(validateJsonSchema(schema, { version: 'v3.3.0' }), null);
  assert.match(validateJsonSchema(schema, { version: 'v3.3.beta' })!, /does not match pattern/);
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

test('only supplied scalar parameters and form arrays reach the upstream', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: {
    openapi: '3.1.0', paths: { '/menu': { get: { operationId: 'list', parameters: [
      { in: 'query', name: 'toString' }, { in: 'query', name: 'tag', style: 'form', explode: true,
        schema: { type: 'array', items: { type: 'string' } } },
      { in: 'query', name: 'option', schema: {} },
    ] } } },
  }, baseUrl: 'https://catalog.example', fetch });
  for (const option of [{ size: 4 }, ['x', {}], [[1]], [null], Number.NaN]) {
    await assert.rejects(async () => tool.handler({ option }, ctx()));
  }
  assert.equal(calls.length, 0);
  await tool.handler({ tag: ['rye', 'a & b'], option: false }, ctx());
  assert.equal(calls[0].url, 'https://catalog.example/menu?tag=rye&tag=a+%26+b&option=false');
});

test('the importer checks sibling routes before resolving host credentials, even with a filter', async () => {
  const { calls, fetch } = fakeFetch();
  let credentials = 0;
  const [tool] = importOpenApiTools({
    document: { openapi: '3.1.0', paths: {
      '/catalog/{item}': { get: { operationId: 'lookup', parameters: [{ name: 'item', in: 'path' }] } },
      '/catalog/a%62c': { get: {} },
      '/catalog/{item}.json': { get: {} },
      '/catalog/summary': { $ref: '#/components/pathItems/Summary' },
    } },
    filter: op => op.operationId === 'lookup',
    baseUrl: 'https://catalog.example', fetch,
    upstreamAuth: { value: () => { credentials++; return 'test'; } },
  });
  for (const item of ['abc', 'file.json', 'summary', 'a/b', 'a\\b', 'a%2Fb', '']) {
    await assert.rejects(async () => tool.handler({ item }, ctx()));
  }
  assert.equal(credentials, 0);
  assert.equal(calls.length, 0);
  await tool.handler({ item: 'two loaves' }, ctx());
  assert.equal(credentials, 1);
  assert.equal(calls.length, 1);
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

test('the operation overrides a shared parameter in place after local references resolve', () => {
  const [tool] = importOpenApiTools({ document: {
    openapi: '3.1.0',
    components: { parameters: { count: { name: 'size', in: 'query', required: true, schema: { type: 'integer', maximum: 3 } } } },
    paths: { '/orders': {
      parameters: [{ name: 'size', in: 'query', schema: { type: 'integer', maximum: 100 } }, { name:'q', in:'query', required:true }],
      get: { parameters: [{ $ref: '#/components/parameters/count' }] },
    } },
  } });
  const schema = tool.inputSchema as JsonSchema;
  assert.deepEqual(schema.required, ['size','q']);
  assert.deepEqual(schema.properties!.size, { type: 'integer', maximum: 3 });
});

test('host headers win case-insensitively and only a declared request body is sent', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({
    document: { paths: { '/orders': { post: { parameters: [{ name: 'X-Api-Key', in: 'header' }] } } } },
    headers: { 'X-API-KEY': 'configured' }, fetch,
  });
  await tool.handler({ 'X-Api-Key': 'unused', body: { unused: true } }, ctx());
  const request = calls[0].init;
  assert.equal(new Headers(request.headers).get('x-api-key'), 'configured');
  assert.equal(request.body, undefined);
});

test('an explicitly named __proto__ parameter is a normal own schema property', () => {
  const [tool] = importOpenApiTools({ document: {
    paths: { '/orders': { get: { parameters: [{ name:'__proto__', in:'query', schema: { type:'string' } }] } } },
  } });
  const schema = tool.inputSchema as JsonSchema;
  assert.equal(Object.hasOwn(schema.properties!, '__proto__'), true);
  assert.deepEqual(schema.properties!['__proto__'], {type:'string'});
});

test('the default HTTP policy omits ambient credentials and refuses redirects', async () => {
  const { calls, fetch } = fakeFetch();
  const [tool] = importOpenApiTools({ document: doc, fetch });
  await tool.handler({ petId: 'abc' }, ctx());
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.redirect, 'error');
});

test('schema expansion has a depth bound and recursive local references still terminate', () => {
  const make = (schema: unknown) => importOpenApiTools({document: {
    openapi: '3.1.0', components: { schemas: { Value: schema } },
    paths: { '/tree': { post: { requestBody: { content: {
      'application/json': { schema: { $ref: '#/components/schemas/Value' } },
    } } } } },
  }});
  const [tool] = make({type:'object', properties: { child: { $ref: '#/components/schemas/Value' } }});
  assert.deepEqual((tool.inputSchema as JsonSchema).properties!.body, { type:'object', properties: { child: {} } });
  let schema: unknown = { type:'integer' };
  for (let i=0; i<70; ++i) schema = {type:'array', items:schema};
  assert.throws(() => make(schema), /import limit/);
});
