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
  documents: ['llms', 'agents-md', 'catalog', 'a2a-card',
    'mcp-connection-card', 'mcp-connection-alias'],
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

The MCP connection card contains public transport information. Select each
path separately. If your `render` function adds branding, serve the same
public response on both connection paths.

| Path | Surface label | Eligible for anonymous rendering |
| --- | --- | --- |
| `/.well-known/ai-catalog.json` | `catalog` | Yes |
| `/mcp/server-card` | `mcp-connection-card` | Yes |
| `/.well-known/mcp/server-card.json` | `mcp-connection-alias` | Yes |
| `/.well-known/mcp-server-card.json` | `mcp-tool-card` | No, its inventory depends on the caller |

POST, checkout, tool invocation, payment and unrelated routes continue
through the normal host checks.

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

Configure `basePath` to match the gateway. The labels in the table above
let you compare direct reads of the slash alias with reads of the canonical
card. Other labels include `llms`, `agents-md`, `agents`, `a2a-card`,
`a2a-alias`, `webmcp-script`, `mcp`, `a2a` and `markdown`.
OPTIONS is excluded. A 405 on an expected MCP GET counts as an HTTP error.
A successful HTTP response can still carry a tool error.
[MCP connection analytics](mcp-analytics.md) inspects the operation outcome separately.
Aggregate deltas
across instances in your own metrics system. Local buckets reset on restart,
and CDN hits can bypass the application. Totals cannot identify unique visitors
or establish which document led a client to connect.

### Compare domain-root and mounted traffic

By default, regular homepage visits are excluded. To count them, use
`createAgentCounter({ basePath: '/agent', domainRoot: true })` and call
`record` in the host handler that sees the public requests. This adds
`homepage` for GET and HEAD on `/`, including human visits. Passing
`{ markdown: true }` still records only `markdown`.

With a prefix like `/agent`, this option also distinguishes the three
well-known paths in the table when clients ask for them at the origin root.
For example, a 404 on `/.well-known/ai-catalog.json` counts as a
`root-catalog` error while a 200 on `/agent/.well-known/ai-catalog.json`
counts as a served `catalog`. The two root card labels are
`root-mcp-connection-alias` and `root-mcp-tool-card`. Pass
`{ original: outerRequest }` on rewrites so the counter sees the public
path and method. With no prefix, the normal labels apply at the root.
Counters only observe requests you pass in. Your host still needs to route
each public URL.
