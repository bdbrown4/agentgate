# Tool validation

AgentGate validates MCP arguments before the handler runs. A call from
`/webmcp.js` goes through the same MCP endpoint. A validation error returns
JSON-RPC code `-32602` and the first problem found.

Use an object at the root of each MCP and WebMCP tool input schema. If the
caller omits `arguments` or sends `null`, the gateway validates `{}`. Nested
`null` values stay intact. The built-in validator does not coerce values or
apply property defaults. The standalone `validateJsonSchema` function also
accepts arrays and primitives at the root.

## Structured tool results

AgentGate 3 can [generate compact responses](efficiency.md#automatic-compact-responses)
from explicit field annotations. Required and optional fields are preserved unless marked.

An optional `outputSchema` describes the JSON object a successful tool
returns in `structuredContent`. For example, a client can use this tool's
schema to read a total without parsing prose or guessing the currency.

```ts
import type { McpTool } from '@bdbrown4/agentgate';

const exampleQuote: McpTool = {
  name: 'example_quote',
  public: true,
  inputSchema: { type: 'object', additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { totalCents: { type: 'integer', minimum: 0 }, currency: { const: 'USD' } },
    required: ['totalCents', 'currency'],
    additionalProperties: false,
  },
  handler() {
    const data = { totalCents: 2000, currency: 'USD' };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
  },
};
```

The schema appears in `tools/list` and the caller's MCP tool card.
With `webMcp.result: 'structured'`, the generated script also supplies
it to `window.toolManager`. Raw WebMCP returns the full result envelope,
so the schema for its nested data would describe the wrong value.

AgentGate checks the serialized data after both tool hooks, including
cache hits. The gateway's JSON Schema validator checks the output even
when the input uses Standard Schema. A missing or mismatched object
produces a tool error and withholds both the unchecked result and its
text copy. With an output schema, tool error data moves to
`_meta['io.github.bdbrown4.agentgate/errorData']`. Pending and denied
approval notices use its `approval` field. This keeps the notices
readable by clients that validate every `structuredContent` value.
JSON-RPC errors and native elicitation keep their existing formats.
Omitting `outputSchema` leaves results and notices unchanged.

Validation happens after execution. It cannot undo side effects.
Check the status of a write before retrying it.

## Plain JSON Schema

The built-in subset works without a runtime dependency. For example, this
schema accepts a retail order with either a pickup date or a delivery address.

```ts
import { validateJsonSchema } from '@bdbrown4/agentgate';

const order = {
  type: 'object',
  $defs: { sku: { type: 'string', pattern: '^SKU-[0-9]+$' } },
  properties: {
    channel: { const: 'retail' },
    sku: { $ref: '#/$defs/sku' },
    pickup: { type: 'string', format: 'date' },
    address: { type: 'string', minLength: 1 },
  },
  required: ['channel', 'sku'],
  oneOf: [{ required: ['pickup'] }, { required: ['address'] }],
  additionalProperties: false,
};

const problem = validateJsonSchema(order, {
  channel: 'retail', sku: 'SKU-4', pickup: '2028-02-29',
}); // null
```

| Constraint | Behavior |
| --- | --- |
| `type` | Object, array, string, number, integer, boolean, null and arrays of these type names. |
| `properties`, `required`, `additionalProperties` | Object fields, presence and extra fields. Property schemas and the extra fields rule accept booleans or schemas. |
| `items`, `minItems`, `maxItems`, `uniqueItems` | A single item schema (including a boolean) and array length limits. With `uniqueItems: true` each item must be structurally distinct. |
| `minimum`, `maximum` | Inclusive number limits. |
| `enum`, `const` | Structural JSON equality. Array order matters. Object key order does not. |
| `minLength`, `maxLength` | String length in Unicode code points. |
| `pattern` | JavaScript regular expressions in Unicode mode. Use `^` and `$` to match the entire string. |
| `format` | Known string formats use the checks below. Unknown names are annotations by default. Use `type` to require a string. |
| `allOf`, `anyOf`, `oneOf` | All, at least one, or exactly one branch must match. Other constraints on the same node still apply. |
| `$ref` | `#` or a JSON Pointer into the current tool schema, including `$defs` and `definitions`. The reference and sibling constraints both apply. |

No remote schema is fetched. Missing or malformed references return an error.
Nested data can refer back to its parent schema. The validator limits traversal
to 64 nested levels and 50,000 validation or comparison steps per call.
An incompatible explicit `type` rules out a branch before its other constraints
run. A limit error or unsupported rule encountered during evaluation stops
validation, including inside `anyOf` and `oneOf`.

### String formats

- `date`, `time`, `date-time` check Gregorian dates and times with seconds and
  an offset or `Z`. Fractional seconds are optional. Leap seconds are unsupported.
- `email` checks ASCII dot-atom addresses. `hostname` checks ASCII host labels.
  These checks do not establish reachability or ownership.
- `uuid` uses the 8-4-4-4-12 hexadecimal form. `ipv4` uses four decimal octets.
  `ipv6` uses the platform URL parser for an unbracketed address.
- `uri` checks an absolute identifier with the platform URL parser.
  `uri-reference` also accepts relative references. `url` accepts HTTP and HTTPS.
- OpenAPI [`byte`](https://spec.openapis.org/registry/format/byte) checks
  canonical standard base64 with padding when needed.
  [`password`](https://spec.openapis.org/registry/format/password) is a display
  hint. Apply separate constraints such as `minLength` for content requirements.

### OpenAPI and custom formats

`importOpenApiTools` preserves format names in the schemas advertised by MCP
and WebMCP. For example, an OpenAPI query parameter can use
`{ type: 'string', format: 'store-id', minLength: 3 }`. The built-in validator
requires a string at least three characters long. It treats `store-id` as
metadata. A second parameter with `format: 'date'` still rejects invalid
dates. Numeric formats such as `int32` do not impose bounds. Specify `minimum`
and `maximum` to enforce a range.

Version 2.5.0 rejected unknown string formats. To retain that behavior, pass
`{ strictFormats: true }` as the fourth argument to `validateJsonSchema`.
The third argument is the diagnostic path and defaults to `'$'`. To apply
the option to every plain JSON tool schema, set the gateway's `validator`.

```ts
import {
  createAgentGateway, importOpenApiTools, validateJsonSchema, type OpenApiDocument,
} from '@bdbrown4/agentgate';

export function createMenuGateway(document: OpenApiDocument) {
  return createAgentGateway({
    site: { name: 'Menu', url: 'https://menu.example' },
    mcp: { tools: importOpenApiTools({
      document,
      filter: op => op.method === 'get' && op.path === '/menu',
      public: () => true,
    }) },
    validator: (schema, value) => validateJsonSchema(schema, value, '$', { strictFormats: true }),
  });
}
```

Strict mode reports a schema error when validation reaches a string with an
unknown format, including inside a reference or an alternative. It cannot
define the semantics of a custom format. Supply your own validator if
`store-id` needs a domain-specific check. In default mode, branches that
differ only by unknown format names can both match, so use a distinguishing
constraint such as `const` when selecting a single `oneOf` branch.

### Limits and migration

Use only trusted, reviewed patterns. The built-in validator limits pattern
sources to 512 UTF-16 code units and matched strings to 4,096. It conservatively
rejects backreferences, lookarounds, named groups and groups followed by `*`,
`+` or a braced quantifier. The native regular expression engine has no time
limit. Keep input sizes small and use a dedicated validator for complex patterns.

For example, the slug pattern `^(?:[a-z0-9]+-)*[a-z0-9]+$` and repeated
alternatives `^(foo|bar)+$` both produce an `unsupported pattern construct
(quantified group)` error. These restrictions apply in both format modes.
An unquantified group such as `^(foo|bar)$` works for a single choice.

Earlier releases skipped several constraints. Check your existing tool schemas
before upgrading. A recognized unsupported assertion
such as `not`, `if`, `multipleOf`, `patternProperties` or
`unevaluatedProperties` now returns a validation error when evaluated.
Metadata and arbitrary extension fields do not enforce constraints. The
validator does not perform a full schema or dialect check at registration.

For full draft support, custom formats, schema anchors or external references,
set the gateway's top-level `validator(schema, value)` option to a synchronous
validator you supply. Return `null` on success or a public error message on
failure. This replaces the built-in validator for plain JSON schemas.

## Standard Schema and WebMCP

A Standard Schema tool validates through its own `~standard.validate` method.
The tool handler receives the parsed output, including transformations.
Provide `mcp.jsonSchema(schema)` to describe the accepted input to clients.
The converter runs for both `tools/list` and `/webmcp.js`, including tools
registered by plugins. It should return a JSON-serializable schema.

Without a converter both surfaces advertise `{ type: 'object' }` for Standard
Schema inputs. Server-side validation still uses the original schema.
The browser script registers only tools visible to an anonymous caller.
