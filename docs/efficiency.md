# Measure tool responses

Use a saved JSON fixture to answer two questions. How much data does a
client receive? Which parts could your app return just once?

## Check a fixture locally

Save a representative result as `quote.json`. Use synthetic or redacted data
for fixtures, especially when recording checkout responses.

```sh
npx @bdbrown4/agentgate efficiency ./quote.json
npx @bdbrown4/agentgate efficiency ./quote.json --max-bytes 4096 --json
echo '{"items":[{"id":1},{"id":1}]}' | npx @bdbrown4/agentgate efficiency -
```

The command reads a local file or standard input. It never loads a gateway
configuration or calls a tool. Reports contain counts, flags and suggestions.
They omit sample values, field names and file contents.

- **0** means the analysis succeeded and met any supplied budget.
- **1** means the payload exceeded `--max-bytes`. An exact match passes.
- **2** means invalid arguments or unreadable, malformed or oversized input.

Supply one UTF-8 JSON value, up to 4 MiB, 100,000 values and depth 64.
The file and standard input limits apply before parsing. The analyzer also
limits the size of serialized JSON. A budget is a check only. It never
changes a response.

## Read the report

The analyzer accepts a raw result, an MCP tool result or a JSON-RPC reply.
Use the same kind of fixture for each side of a comparison.

| Field | Meaning |
| --- | --- |
| `bytes` | UTF-8 size of the whole parsed value serialized as compact JSON. Includes any supplied envelope and text copy. Excludes indentation, HTTP headers, SSE framing and compression. |
| `estimatedTokens` | Bytes divided by four, rounded up. Actual token usage varies by model and client. |
| `repeatedObjects` | Extra copies of identical records, ignoring object key order. A repeated parent counts once including its children. |
| `repeatedImageUrls` | Extra occurrences of matching image URLs, including those in repeated records. This heuristic uses common image fields and file extensions. |
| `textMirror` | An MCP text block parses to the same JSON as `structuredContent`. The analyzer checks up to eight candidate blocks. |
| `maxBytes`, `overBudget` | Optional inclusive byte limit and whether the supplied value exceeded it. |
| `recommendations` | Suggestions to review with the people who consume the tool. |

When a result has `structuredContent`, the analyzer counts repeated records
and images there. A matching text block still contributes to total bytes.
Some clients depend on the text copy. Keep both forms consistent.

## Automatic compact responses

Starting in 3.0, set `"x-agentgate-compact": "omit"` on a named property
in a tool’s output schema. The handler keeps one job, returning the full
result. Each client chooses whether to receive the smaller form.

```ts
import type { McpTool } from '@bdbrown4/agentgate';

const product: McpTool = {
  name: 'get_product',
  public: true,
  description: 'Read the featured product and its price.',
  inputSchema: { type: 'object', additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      priceCents: { type: 'integer' },
      image: { type: 'string', 'x-agentgate-compact': 'omit' },
    },
    required: ['title', 'priceCents', 'image'],
    additionalProperties: false,
  },
  handler() {
    const item = { title: 'Sourdough', priceCents: 1000, image: '/loaf.jpg' };
    return { structuredContent: item, content: [{ type: 'text', text: JSON.stringify(item) }] };
  },
};
```

| Arguments | Successful structured result |
| --- | --- |
| `{}` or `{"responseMode":"full"}` | `{"title":"Sourdough","priceCents":1000,"image":"/loaf.jpg"}` |
| `{"responseMode":"compact"}` | `{"title":"Sourdough","priceCents":1000}` |

AgentGate advertises the optional input and a combined `anyOf` output
schema. A compact shape can match both branches when only optional
properties are marked. The SDK adds guidance to tool descriptions and
the public handshake for explicitly public tools. Scoped tools receive
their guidance in the caller-specific listing. The generated script and
configured detailed guides share those descriptions.

The SDK consumes the mode before validating business input. Handlers,
approval checks and hooks see the original business arguments. After the
hooks, the SDK validates the full structured result, projects it once and
checks the compact shape. A compact success replaces all `content` blocks
with one JSON text copy of the projection. Other result metadata stays
intact. Full responses, errors and approval notices keep their existing
behavior. Use a manual formatter when attachments or separate human
instructions must survive.

### What to mark

- Only explicitly marked properties are omitted. Optional fields stay
  unless marked. A marked required property remains required in the full
  result. Nested objects and arrays of records are supported.
- Use an object input with no existing `responseMode` field. Standard
  Schema tools need an object schema from `mcp.jsonSchema`. Complex root
  constraints that could conflict with the generated option are rejected.
- Use manual formatting for schemas with references, identifiers or
  anchors, and for changes through conditional, tuple or union branches.
  Unsupported combinations fail registration with an explanation.
- Any caller who can request compact data can also request the full
  result. Apply access controls before formatting. Keep totals, units,
  fulfillment details and other decision-critical fields in both modes.

See the [public catalog example](../examples/public-catalog/gateway.ts)
for a projection inside an array.

## Offer a compact result

Use a manual formatter for renaming, regrouping and computing new values.
Leave automatic annotations off for that tool.

Import the helpers from the SDK root or the browser-compatible subpath.
Give callers a choice by adding an optional `responseMode` string with enum
values `full` and `compact` to the tool’s input schema. Describe both shapes
in the output schema and test clients against each.

Tell agents what compact mode retains in the tool description or server
instructions. For example, “For get_product, use `responseMode: "compact"`
for a price check. The full result also includes the image.” Run
[Doctor](doctor.md#compact-response-guidance) to check that agents can
discover the option outside the parameter schema.

```ts
import {
  analyzeToolResult, pickFields, selectResponse, type ResponseMode,
} from '@bdbrown4/agentgate/efficiency';

const product = { id: 'loaf', title: 'Sourdough', priceCents: 1000, image: '/loaf.jpg' };
function present(mode?: ResponseMode) {
  return selectResponse(product, mode, item =>
    pickFields(item, ['id', 'title', 'priceCents']));
}

const full = analyzeToolResult(present());
const compact = analyzeToolResult(present('compact'), { maxBytes: 256 });
console.log(full.bytes, compact.bytes, compact.overBudget);
```

`selectResponse` returns the original object for `full` or an omitted mode.
It calls the projection once for `compact`. `pickFields` copies only named,
own enumerable properties. It is shallow, so project nested items explicitly.
Apply authorization and privacy rules before formatting either result.

[Rustbelt’s quote tool](rustbelt-bakehouse.md) prices the basket once.
Its compact form lists each item under its pickup window and retains
slicing choices, discounts and totals. For a regression test, compare the
amounts and fulfillment details first, then check the byte budget.
