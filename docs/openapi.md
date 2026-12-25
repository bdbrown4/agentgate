# OpenAPI import

For Python, .NET, Go and Rust, see [Native OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/).

Use `importOpenApiTools` in a TypeScript gateway to expose selected operations
from a reviewed OpenAPI 3.0 or 3.1 document. In this example, an assistant
presents `ORDERS_AGENT_KEY` to the gateway to look up individual orders.
The gateway uses a separate read-only token to call the API. Use this
mapping only when the assistant may read **every** order the upstream
credential can access.

```ts
import { readFileSync } from 'node:fs';
import { createAgentGateway, importOpenApiTools } from '@bdbrown4/agentgate';

const key = process.env.ORDERS_AGENT_KEY;
const token = process.env.ORDERS_API_TOKEN;
if (!key || !token) throw new Error('Set ORDERS_AGENT_KEY and ORDERS_API_TOKEN');

const document = JSON.parse(readFileSync('openapi.json', 'utf8'));
const tools = importOpenApiTools({
  document,
  baseUrl: 'https://api.example.com',
  filter: op => op.method === 'get' && op.path === '/orders/{id}',
  scopes: () => ['orders:read'],
  upstreamAuth: { value: 'Bearer ' + token },
});

const gateway = createAgentGateway({
  site: { name: 'Shop', url: 'https://shop.example' },
  auth: { keys: [{ key, scopes: ['orders:read'] }] },
  mcp: { tools },
});
```

## JSON or YAML

Pass a parsed object, or supply a parser for raw text. Install your own
YAML dependency if needed. Convert Swagger 2.0 documents to OpenAPI 3
before importing them.

```ts
import { readFileSync } from 'node:fs';
import { importOpenApiTools } from '@bdbrown4/agentgate';
import { parse } from 'yaml';

const tools = importOpenApiTools({
  document: readFileSync('openapi.yaml', 'utf8'),
  parseDocument: raw => parse(raw),
  baseUrl: 'https://api.example.com',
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

The gateway importer considers `get`, `post`, `put`, `patch` and `delete`. It
builds one MCP tool per selected operation and checks the names after
normalization and truncation to 64 characters. Collisions stop the import.

Keep the **complete route table** in the document. If you import
`GET /orders/{id}` and exclude `GET /orders/export`, calling the first tool
with `id: "export"` must never reach the second operation. The importer checks
the resolved path against routes for the same method before obtaining a
service credential. The upstream must still protect any route the document
omits.

### Argument mapping

| OpenAPI declaration | Tool input and HTTP behavior |
| --- | --- |
| Path parameter | A required scalar in one unencoded segment. Empty segments, separators, dot segments and pre-encoded escapes are refused. |
| Query parameter | A scalar or an array of scalars using exploded `form` serialization. For example, `tag: ["rye", "oat"]` becomes `tag=rye&tag=oat`. |
| Header parameter | A scalar with a valid header name, subject to the [header restrictions](#credentials). |
| Request body | A single `body` argument, required if the declaration says so. A string containing JSON stays a JSON string. An explicit `null` stays JSON null when the schema permits it. |

An operation parameter overrides the shared parameter with the same name
and location. Header names compare case-insensitively. Arguments share one
flat object, so duplicate names across locations and a parameter named
`body` alongside a payload are ambiguous and fail import. Declare large
numeric identifiers as strings to preserve their digits.

Use a custom handler for object parameters, composite path values,
`allowReserved: true`, parameter `content`, or other serialization styles.
For payloads the importer prefers a declared `application/json`, then a
concrete `+json` media type such as `application/merge-patch+json`. It sends
the selected type. A body with only wildcard, form, multipart or non-JSON
content fails import. **TypeScript uses Fetch, which cannot send GET
bodies.** A GET tool omits the payload even if the API marks it required.
Bind an API that depends on such a body through a different transport.

### References and request validation

Use a reviewed OpenAPI 3.0 or 3.1 document and declare its version. The
importer resolves local JSON Pointer references in parameters, request
bodies and supported schema positions. It decodes URI fragments and pointer
escapes (`~0` and `~1`). A missing target, an external reference or a loop
in parameter or request body declarations fails import. Each expansion has
limits of 64 levels and 100,000 visits. A recursive **schema** edge becomes
`{}`, so validate deeper data in a handler when those constraints matter.

| Rule | OpenAPI 3.0 | OpenAPI 3.1 |
| --- | --- | --- |
| Schema `$ref` with sibling constraints | Uses the referenced schema alone. | Applies both schemas through `allOf`. |
| Nullable values | `nullable: true` with an explicit type adds the null type. | Declare null in the schema, for example `"type": ["string", "null"]`. |
| Exclusive bounds | Boolean `true` requires a numeric `minimum` or `maximum` and converts it to the matching exclusive bound. | Use a numeric `exclusiveMinimum` or `exclusiveMaximum`. |

For example, a referenced amount permits 1 through 10. A 3.1 reference
with adjacent constraints of 3 through 30 permits **3 through 10**.
The same 3.0 reference still permits 1 through 10. Boolean schemas retain
their meaning, and literal defaults, examples and enum data stay intact.

A server-generated `readOnly: true` field drops out of the request body's
property list and required fields. Supplying that field, even as `null`,
is refused before dispatch, including when extra properties are allowed.
Check the [validation guide](validation.md) for the supported schema subset
and [shared request examples](../connect/openapi-conformance.py) for
expected calls and refusals.

## Credentials

- Set a fixed `baseUrl` for the reviewed service. The default client omits
  ambient credentials and refuses redirects. The application controls any
  custom `fetch` implementation and its destination policy.
- The importer never copies the caller's authorization header or cookies.
  It skips `in: cookie` parameters. Explicit `in: header` declarations for
  `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` are
  skipped unless `includeSensitiveHeaders: true` allows caller input.
- The transport owns `Host`, `Connection`, `Content-Length`, `Content-Type`,
  `Content-Encoding`, `Transfer-Encoding`, `TE`, `Trailer` and `Upgrade`.
  Those declarations never become arguments. Host-configured `headers`
  override argument values, followed by `upstreamAuth`. Supply the full
  header value, including `Bearer ` when needed.
- Successful responses are text content. HTTP failures set `isError` and
  include status and response text. Review both bodies before exposing an
  operation. If an account-specific response needs filtering, use a handler
  that checks resource ownership and returns only permitted fields.

## Pair with an explicit policy

The gateway checks imported tools when you register them. Use `filter`
to choose operations. Each selected operation needs a nonempty `scopes`
list or a `public` callback that returns `true`. The callbacks receive the
lowercase HTTP method, path and optional operation ID. Scopes take precedence.

For example, a shop can offer public catalog browsing alongside scoped
access to order details.

```ts
import { importOpenApiTools, type OpenApiDocument } from '@bdbrown4/agentgate';

function shopTools(document: OpenApiDocument) {
  return importOpenApiTools({
    document,
    baseUrl: 'https://api.example.com',
    filter: op => op.method === 'get' && ['/catalog', '/orders'].includes(op.path),
    public: op => op.path === '/catalog',
    scopes: op => op.path === '/orders' ? ['orders:read'] : [],
  });
}
```

Configure an identity source for scoped tools. Bind an [approval gate](approver-integration.md)
for operations you mark with `requireApproval`. Upstream credentials authorize
the gateway's own requests to the API. [Tool policies](permissions.md#tool-policy)
govern which agents can invoke each operation.
