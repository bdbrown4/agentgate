# OpenAPI import

Turn an existing OpenAPI (or Swagger) document into MCP tools with
`importOpenApiTools`. No runtime dependency: you bring the document (and, if
it is YAML, your own parser).

```ts
import { importOpenApiTools } from '@bdbrown4/agentgate';

const tools = importOpenApiTools({
  document: await fetch('https://api.example.com/openapi.json').then((r) => r.json()),
  baseUrl: 'https://api.example.com',        // overrides the document's servers[0]
  filter: (op) => op.path.startsWith('/orders'),
  scopes: (op) => (op.method === 'get' ? ['orders:read'] : ['orders:write']),
  upstreamAuth: { value: () => process.env.ORDERS_API_TOKEN! },
});

createAgentGateway({ site, mcp: { tools } });
```

## JSON or YAML

`document` is a parsed object, or raw text when you pass `parseDocument`:

```ts
import { parse } from 'yaml'; // your dependency, not ours

const tools = importOpenApiTools({
  document: readFileSync('openapi.yaml', 'utf8'),
  parseDocument: (raw) => parse(raw),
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

## What it does

- One MCP tool per operation (`get`/`post`/`put`/`patch`/`delete`).
- Path, query and header parameters plus the request body become one flat
  JSON Schema input.
- Local `$ref`s (`#/components/...`) are inlined; cycles break to `{}`.
- The tool calls the upstream URL with `fetch` and returns the response body
  as text (JSON pretty-printed), marking 4xx/5xx as `isError`.

## Credentials

The calling agent's token is **never** forwarded upstream. Upstream
credentials come only from `upstreamAuth` / `headers`, which you control.
Declared `authorization` and `cookie` parameters are skipped unless
`includeSensitiveHeaders: true` - they are the upstream's secrets, not
yours to import by accident.

## Pair with an explicit policy

Imported tools are as open as any other tool without scopes. Pair the import
with `scopes` (per operation) and `access: { requireExplicitPolicy: true }` so
nothing from your API ends up silently public.
