# Public reading, content signals and counters

All three choices are independent. The defaults leave origin handling with the
host and produce no signals or counts.

## Anonymous documents

Create the handler after constructing your gateway. Put it before any
host-specific origin gate. Fall through to your normal handler on a non-match.

```ts
import { createAgentGateway, publicDocumentHandler } from '@bdbrown4/agentgate';

const gateway = createAgentGateway({
  site: { name: 'Corner Bakery', url: 'https://shop.example' },
  guides: { agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true },
});
const read = publicDocumentHandler(gateway, {
  documents: ['llms', 'agents-md', 'catalog', 'a2a-card', 'mcp-connection-card'],
  origins: ['https://reader.example'],
});

export async function route(request: Request, next: (request: Request) => Promise<Response>) {
  const document = await read(request);
  return document ?? next(request);
}
```

Only enabled built-in routes can match. Paths include the gateway base path.
The other available labels are `agents`, `a2a-alias` and `webmcp-script`.
Select `origins: ['*']` only for public documents that any browser may read.
An exact allowlist varies on Origin, including responses to same-site requests
without that header. Preflight accepts GET and HEAD, Accept and the version
header on A2A cards. Link, Content-Signal and X-Markdown-Tokens are readable
by the browser. A request carrying a disallowed Origin returns 403.

GET and HEAD render the same anonymous GET using the configured site origin.
Only representation headers are forwarded. The query string, cookies, keys
and authorization are discarded. HEAD drops the body. Pass trusted adapter
information as `read(request, { remoteAddress })` if using IP rate limits.
An optional `render(anonymousRequest)` may supply static host branding.
Only return public data there. Do not read ambient sessions or cookies.
The handler rejects responses that set cookies, advertise credentials, issue
authentication challenges or vary on identity headers.

The caller-specific MCP tool card is never eligible. The MCP connection card
contains public transport information. POST, checkout, tool invocation, payment
and unrelated routes continue through the normal host checks.

## Content preferences

```ts
import { contentSignal, contentSignalHeaders } from '@bdbrown4/agentgate/signals';

const policy = { search: 'yes', 'ai-input': 'yes', 'ai-train': 'yes' } as const;
const headers = contentSignalHeaders(policy, { Vary: 'Accept' });
const robotsLine = 'Content-Signal: ' + contentSignal(policy);
```

This example explicitly welcomes all three uses. Each host chooses which
directives to include with a value of yes or no. The header helper copies
existing headers and preserves any existing policy. The optional `signals`
setting on the document handler accepts the same object. Apply it only to
public responses. The preference does not enforce compliance or guarantee
indexing, inclusion in answers, or model training.

## Anonymous counts

```ts
import { createAgentCounter } from '@bdbrown4/agentgate/traffic';

const counts = createAgentCounter({
  hours: 6,
  onCount: delta => console.info(JSON.stringify(delta)),
});

function observe(request: Request, response: Response) {
  counts.record(request, response.status);
  return response;
}
```

Instrument the final response once. Use `{ markdown: true }` as the third
argument on a public page negotiated to Markdown. If a rewrite calls another
handler, pass `{ original: outerRequest }` with the inner request or count
only at the outer handler. Identity deduplication is in-process and lasts
only while the request objects remain reachable.

`snapshot()` returns new objects with the UTC hour start in milliseconds,
a fixed surface label, GET, HEAD or POST, an HTTP outcome and count.
The process holds up to 24 hourly buckets. It keeps no raw URLs or IDs.
The optional callback receives a one-request delta with the same fields.
Errors from that callback do not affect the response. Avoid logging the
request or wrapping the event with user details.

Configure `basePath` to match the gateway. Counters cover the document paths,
the MCP tool card, MCP, A2A and explicitly marked public Markdown.
OPTIONS is excluded. A 405 on an expected MCP GET counts as an HTTP error.
A successful HTTP response can still carry a tool error. Aggregate deltas
across instances in your own metrics system. Local buckets reset on restart,
and CDN hits can bypass the application. Totals cannot identify unique visitors.
