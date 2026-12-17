# Compact catalog search

A book browser may want cover images and descriptions. An agent choosing a book to reserve may only need an identifier, title and availability. A single handler can serve both when the shorter result simply removes fields.

## Mark optional display fields

Save this standalone example as `catalog.ts`. The handler always constructs the full public result. AgentGate uses `x-agentgate-compact` to expose the opt-in request mode and derive a shorter output schema.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

const books = [
  {
    id: 'h-7', title: 'Harbor Birds', available: true,
    cover: 'https://library.example/covers/h-7.webp',
    description: 'An illustrated guide to identifying birds along the shoreline.',
  },
  {
    id: 'g-2', title: 'Garden Plans', available: false,
    cover: 'https://library.example/covers/g-2.webp',
    description: 'A month-by-month guide to a small vegetable garden.',
  },
];

export const gateway = createAgentGateway({
  site: { name: 'Harbor Library', url: 'http://127.0.0.1:3000' },
  surfaces: { a2a: false },
  mcp: {
    tools: [{
      name: 'find_books', public: true,
      annotations: { readOnlyHint: true },
      description: 'Find titles by keyword. Availability can change before checkout.',
      inputSchema: {
        type: 'object', required: ['query'], additionalProperties: false,
        properties: { query: { type: 'string', minLength: 1, maxLength: 80 } },
      },
      outputSchema: {
        type: 'object', required: ['books'], additionalProperties: false,
        properties: {
          books: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              required: ['id', 'title', 'available', 'cover', 'description'],
              properties: {
                id: { type: 'string' }, title: { type: 'string' },
                available: { type: 'boolean' },
                cover: { type: 'string', 'x-agentgate-compact': 'omit' },
                description: { type: 'string', 'x-agentgate-compact': 'omit' },
              },
            },
          },
        },
      },
      handler({ query }: { query: string }) {
        const term = query.trim().toLowerCase();
        const hits = books.filter(book => term && book.title.toLowerCase().includes(term));
        const data = { books: hits };
        return {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
        };
      },
    }],
  },
});
```

Connect the exported `gateway` to a [Node server](/docs/node/) by changing the import in `server.ts` to `./catalog.ts`. Inspect `tools/list`. You should see an added `responseMode` argument. Do not manually register that parameter on a tool using this schema extension.

## Ask for a shortlist

Send the following JSON body to `POST /mcp` with `Content-Type: application/json`. Use this compact request for the first pass.

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "find_books",
    "arguments": { "query": "harbor", "responseMode": "compact" }
  }
}
```

Check `result.structuredContent` for the following object.

```json
{
  "books": [{ "id": "h-7", "title": "Harbor Birds", "available": true }]
}
```

Omit `responseMode` and repeat. The default result adds `cover` and `description` to the same book. A search with no matches returns an empty list in either mode. Validation still checks the full result before projection. Clients also get a text representation of the compact data.

## Keep the contract useful

Keep identifiers, price units, required dates and decision-changing restrictions in the compact result. Remove private fields before constructing **either** response. Every public caller can ask for the full version.

If the shorter answer needs to regroup rows or calculate totals, use [manual projection](/docs/efficiency/) instead. Measure the resulting payload with a [response budget](/examples/verification/) on a representative fixture.
