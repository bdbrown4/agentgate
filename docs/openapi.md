# OpenAPI import

For Python, .NET, Go and Rust, see [Native OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/).

Turn an existing OpenAPI (or Swagger) document into MCP tools with
`importOpenApiTools`. No runtime dependency: you bring the document (and, if
it is YAML, your own parser).

```ts
import { createAgentGateway, importOpenApiTools } from '@bdbrown4/agentgate';

const key = process.env.ORDERS_AGENT_KEY;
if (!key) throw new Error('Set ORDERS_AGENT_KEY');

const tools = importOpenApiTools({
  document: await fetch('https://api.example.com/openapi.json').then((r) => r.json()),
  baseUrl: 'https://api.example.com',        // overrides the document's servers[0]
  filter: (op) => op.path.startsWith('/orders'),
  scopes: (op) => (op.method === 'get' ? ['orders:read'] : ['orders:write']),
  upstreamAuth: { value: () => process.env.ORDERS_API_TOKEN! },
});

createAgentGateway({
  site: { name: 'Shop', url: 'https://shop.example' },
  auth: { keys: [{ key, scopes: ['orders:read', 'orders:write'] }] },
  mcp: { tools },
});
```

## JSON or YAML

`document` is a parsed object, or raw text when you pass `parseDocument`:

```ts
import { parse } from 'yaml'; // your dependency, not ours

const tools = importOpenApiTools({
  document: readFileSync('openapi.yaml', 'utf8'),
  parseDocument: (raw) => parse(raw),
  filter: op => op.method === 'get' && op.path === '/catalog',
  public: op => op.method === 'get' && op.path === '/catalog',
});
```

## Options

| Option | Default | Notes |
| --- | --- | --- |
| `document` | - | Parsed document, or text with `parseDocument` |
| `parseDocument` | none | `(raw: string) => OpenApiDocument` |
| `baseUrl` | `servers[0].url` | Upstream address override |
| `filter` | import all | `(op) => boolean` |
| `name` | `operationId` or slug | `(op) => string` |
| `headers` | none | Extra upstream headers (static or per operation) |
| `includeSensitiveHeaders` | `false` | Import declared `authorization`/`cookie` parameters too |
| `fetch` | `globalThis.fetch` | Used for upstream calls |
| `upstreamAuth` | none | `{ header?, value }` - credential for every upstream call |
| `requireApproval` | none | `(op) => boolean` - mark tools `requiresApproval` |
| `scopes` | none | `(op) => string[]` - scopes per imported tool |
| `public` | none | `(op) => boolean` to explicitly open selected operations when no scopes apply |

## What it does

- One MCP tool per operation (`get`/`post`/`put`/`patch`/`delete`).
- Path, query and header parameters plus the request body become one flat
  JSON Schema input.
- Use scalar path and header values, scalar queries or repeated scalar
  query keys (`style: form` with `explode: true`). For object filters,
  custom serialization or composite path values, write a typed handler.
- Keep the complete route table in the import and use `filter` to select
  operations. A templated request must resolve to a unique operation.
  The importer checks the final path against documented routes of the
  same HTTP method before looking up credentials. Protect undisclosed
  routes in the upstream service and scope its service account narrowly.
- An operation overrides a shared parameter with the same name and location.
  Reserve `body` for a declared request payload. Other arguments cannot create a request body.
- Local `$ref`s (`#/components/...`) are inlined. Cycles break to `{}`.
  Each expansion allows 64 levels and up to 100,000 visits.
- Point `baseUrl` at the final upstream. The default HTTP request refuses
  redirects and omits ambient credentials. A successful response arrives as
  a text block. An HTTP error adds the status and marks the result as `isError`.
  Review the response text you intend callers to see.

## Credentials

The calling agent's token is **never** forwarded upstream. Upstream
credentials come only from `upstreamAuth` / `headers`, which you control.
Declared `authorization` and `cookie` parameters are skipped unless
`includeSensitiveHeaders: true` - they are the upstream's secrets, not
yours to import by accident.

## Pair with an explicit policy

The 3.0 gateway checks imported tools when you register them. Use `filter`
to choose operations. Each selected operation needs a nonempty `scopes`
list or a `public` callback that returns `true`. The callbacks receive the
lowercase HTTP method, path and optional operation ID. Scopes take precedence.

For example, a shop can offer public catalog browsing alongside scoped
access to order details.

```ts
const tools = importOpenApiTools({
  document,
  filter: op => op.method === 'get' && ['/catalog', '/orders'].includes(op.path),
  public: op => op.method === 'get' && op.path === '/catalog',
  scopes: op => op.path === '/orders' ? ['orders:read'] : [],
});
```

Configure an identity source for scoped tools. Upstream credentials authorize
the gateway's own requests to the API. [Tool policies](permissions.md#tool-policy)
govern which agents can invoke each operation.
