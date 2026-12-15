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
import { buildPublicDescription } from '@bdbrown4/agentgate';
const description = buildPublicDescription(gateway, { facts: [{ title: 'Hours', body: '9-5 ET' }] });
```

Three renderers turn it into documents you can serve anywhere:

| Renderer | Output |
| --- | --- |
| `renderAgentsPage(description)` | Self-contained HTML (no scripts) |
| `renderAgentsMarkdown(description)` | Markdown |
| `renderLlmsTxtGuide(description)` | A richer llms.txt body |

## Enabling the guide routes

```ts
createAgentGateway({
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
The helpers in `src/discovery.ts` let a host opt in:

```ts
import { agentDiscoveryHeaders, agentHeadTags, agentNotice } from '@bdbrown4/agentgate';

const headers = agentDiscoveryHeaders(gateway, { link: res.getHeader('link'), vary: res.getHeader('vary') });
// { link: '<.../agents>; rel="alternate"; type="text/html", ..., <.../ai-catalog.json>; rel="ai-catalog", ...',
//   vary: 'Accept' }
const tags = agentHeadTags(gateway);   // <link rel="ai-catalog" ...> etc. for <head>
const notice = agentNotice(gateway);   // a small <aside> linking the guides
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
