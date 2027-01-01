# Agent guides and host-page discovery

AgentGate can publish a plain-language description of your site for agents -
what you expose, where to connect and what a caller can already do anonymously.
Everything is opt-in, and every document is built from the **anonymous** view of
the registry: scoped tools are never named.

## The shared description

`buildPublicDescription(gateway, options?)` returns one structured description:
site name and canonical URL, the MCP and A2A endpoints, the catalog URL, the
tools an anonymous caller can see (with `title`, description, whether the tool
registers in browsers, whether it needs approval) and any explicit host facts.

```ts
import { buildPublicDescription, type AgentGateway } from '@bdbrown4/agentgate';

export function describeShop(gateway: AgentGateway) {
  return buildPublicDescription(gateway, { facts: [{ title: 'Hours', body: '9-5 ET' }] });
}
```

Three renderers turn it into documents you can serve anywhere:

| Renderer | Output |
| --- | --- |
| `renderAgentsPage(description)` | Self-contained HTML (no scripts) |
| `renderAgentsMarkdown(description)` | Markdown |
| `renderLlmsTxtGuide(description)` | A richer llms.txt body |

## Enabling the guide routes

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

export const gateway = createAgentGateway({
  site: { name: 'Mentor Kitchen Supply', url: 'https://kitchen.example' },
  guides: {
    agents: true,          // GET/HEAD /agents          (HTML)
    agentsMarkdown: true,  // GET/HEAD /agents.md       (Markdown)
    llmsTxt: true,         // rich /llms.txt instead of the link map
    facts: [{ title: 'Data', body: 'Orders reset on restart.' }],
  },
});
```

Off by default: hosts that already publish `/agents` or `/llms.txt` keep their
own routes and layouts. Paths respect `basePath`.

## Markdown negotiation

`/agents` has two representations. A request whose `Accept` header prefers
Markdown gets the Markdown body (`text/markdown`); otherwise you get the HTML.

- Weights are honored (RFC 9110 q-values), including `text/*` and `*/*`.
- Ties and wildcards keep HTML, the primary representation.
- `q=0` means "not acceptable", not "preferred".
- Both representations send `Vary: Accept`; HEAD answers with the negotiated
  headers and no body.
- Only negotiable pages do this. JSON APIs, cards, the MCP and A2A endpoints and
  fixed documents like `/agents.md` are untouched.

`prefersMarkdown(accept)` is exported if your own pages want the same rule.

## Host-page helpers

The gateway advertises itself on its own responses (a `Link` header with
`rel="ai-catalog"`, and `rel="mcp"`/`rel="a2a"`/`rel="llms-txt"` where those are
served). **It cannot and does not touch your homepage** - that response is yours.
The helpers in `sdks/typescript/src/discovery.ts` let a host opt in:

```ts
import {
  agentDiscoveryHeaders, agentHeadTags, agentNotice, type AgentGateway,
} from '@bdbrown4/agentgate';

export function discovery(gateway: AgentGateway, previous: Headers) {
  const headers = agentDiscoveryHeaders(gateway, {
    link: previous.get('Link'),
    vary: previous.get('Vary'),
  });
  return {
    headers,
    tags: agentHeadTags(gateway),
    notice: agentNotice(gateway),
  };
}
```

- `agentDiscoveryHeaders` merges with what you already send: one entry per
  `rel`+`url`, `Vary` tokens deduplicated. It only advertises destinations the
  gateway actually serves.
- `agentHeadTags` emits `<link>` tags; `agentNotice` emits server-rendered HTML.
- `discoveryLinks(gateway)` returns the destinations as data (relative or
  absolute) if you want your own markup.
- **None of them load `/webmcp.js`.** Registering browser tools stays your
  single decision: include the script yourself, exactly once.
- Scope: these helpers are for host pages. Gateway routes describe themselves;
  you never need to add headers there.

Both examples show the pattern: `examples/express/server.ts` serves a homepage
with merged headers, head tags and a notice; `examples/next` renders the notice
and sets discovery headers in `next.config.ts`.

## Page-specific discovery in 2.2

Pass the same `page` to the HTML and HTTP helpers. They announce each enabled
catalog and protocol endpoint, the llms.txt address and both guides. General
guides use `service-doc`. Only this page's Markdown URL uses `alternate`.

```ts
import { agentDiscoveryHeaders, agentHeadTags, type AgentGateway } from '@bdbrown4/agentgate';
import { markdownPage } from '@bdbrown4/agentgate/markdown';

// Mount this handler on the public /menu route only.
async function menu(request: Request, gateway: AgentGateway, previous?: HeadersInit) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return;
  const page = { markdownUrl: '/menu' };
  const headers = new Headers(previous);
  const discovery = agentDiscoveryHeaders(gateway, {
    page, link: headers.get('Link'), vary: headers.get('Vary'),
  });
  if (discovery.link) headers.set('Link', discovery.link);
  if (discovery.vary) headers.set('Vary', discovery.vary);

  const markdown = await markdownPage(request, {
    headers, tokens: true, render: () => '# Menu\n\nOat bread · $7.25\n',
  });
  if (markdown) return markdown;

  const tags = agentHeadTags(gateway, { page });
  const html = '<!doctype html><head>' + tags + '</head><body>Oat bread · $7.25</body>';
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(request.method === 'HEAD' ? null : html, { headers });
}
```

The example shares `Vary: Accept` between representations. Passing `page: {}`
advertises the service documents without claiming a Markdown alternative.
Omit `page` to keep the 2.1 relations and HTML tags. Existing Link entries,
including preloads, keep their original parameters.

The gateway's `basePath` applies to the default endpoints. Use `page.links`
to supply the public URLs of enabled endpoints behind custom rewrites. For
example, `{ markdownUrl: '/shop', links: { mcp: '/api/connect' } }` points
clients to a host-managed MCP rewrite. Supply complete root-relative paths
or absolute HTTP(S) URLs and encode query values. Only include public query
parameters. These helpers generate links. The host must serve the URLs.
Set `absolute: true` on both helpers to expand paths to full URLs.

## Rendering and token estimates

The `@bdbrown4/agentgate/markdown` subpath uses only Web APIs. In edge
middleware, import `prefersMarkdown` from this entry point. Limit rewrites
to public GET and HEAD pages and skip framework navigation or form actions.

`markdownPage` returns `undefined` on an HTML preference, another method, an
absent renderer or a renderer that returns `null`. It accepts synchronous
and asynchronous renderers. HEAD renders the same text for metadata and
returns an empty body. The host handles errors and unavailable data. See
[the storefront example](storefront.md) for a shared public catalog.

Enable `guides: { agents: true, agentsMarkdown: true, llmsTxt: true, tokens: true }`
for token counts on the SDK's Markdown guides. Host pages opt in separately
with `tokens: true`. The default estimate divides the final UTF-8 byte count
by four and rounds up. For a particular tokenizer, pass a function from text
to a non-negative safe integer as `tokens`. Invalid estimates throw a
`RangeError`. Omit `tokens` to leave the estimate off.

If a host appends links or facts after rendering, use
`markdownHeaders(finalText, { headers, tokens: true })` on the complete
string. It returns a copy of the headers with UTF-8 Markdown content type,
merged Vary and the requested estimate. Pass base headers only. Set
body-specific metadata such as ETag after choosing the representation.

## Next.js route handlers

The following handler exports work in App Router catch-all routes.

```ts
import { nextHandlers } from '@bdbrown4/agentgate/next';
import { gateway } from './gateway';
export const { GET, HEAD, POST, DELETE, OPTIONS } = nextHandlers(gateway);
```

Existing GET exports also accept Next's automatic HEAD dispatch. The
gateway invokes each registered document's renderer with the actual method,
preserves status and headers, and sends no body for HEAD. This applies to
the public guides, catalog, cards and WebMCP script. The caller-specific MCP
tool card still performs authorization and keeps private cache headers.
Other GET routes do not automatically become HEAD handlers.
