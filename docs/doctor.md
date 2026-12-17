# AgentGate Doctor

`agentgate doctor <site-url>` checks a deployed site over HTTP: does it
advertise its agent interfaces, do the advertised documents answer, do they say
the same thing, and can an MCP client actually connect and list tools?

```bash
npx agentgate doctor https://kitchen.example
npx agentgate doctor https://kitchen.example --json
npx agentgate doctor https://kitchen.example --header "authorization: Bearer $AGENT_KEY"
npx agentgate doctor https://kitchen.example --front-door --origin https://reader.example --json
```

The library API is `probeSite(url, options?)` from `@bdbrown4/agentgate`; the
CLI is a thin wrapper over it, so both share every check.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The run completed and no check failed (warnings and skips are fine) |
| `1` | The run completed but at least one check failed |
| `2` | Invalid usage, or an incomplete run (the site could not be probed) |

`--json` prints one versioned JSON document (`schemaVersion: 1`) and nothing
else on stdout; problems with the invocation go to stderr.

## What it checks

1. **Homepage** - reachable, 200, HTML.
2. **Discovery** - for each destination (agent guide, Markdown guide, llms.txt,
   AI Catalog, MCP endpoint, MCP tool card, A2A agent card) it records *where*
   the link came from: `body-link`, `head-metadata`, `http-header` or
   `conventional-fallback`. Only a server-rendered `<a href>` in the body
   passes; metadata alone is a warning ("metadata alone cannot pass a
   body-link check"), and links that exist only inside a client-side script are
   reported as requiring JS. Conventional fallbacks are tried when nothing is
   advertised.
3. **Destinations** - each discovered URL answers (protocol endpoints may
   answer 400/401/403/405/406 to GET: a POST-only endpoint is valid; 404 and
   5xx are not).
4. **AI Catalog** - the document parses, and every entry's media type matches
   what its URL actually serves (this is how a `text/plain` llms.txt entry
   pointing at `text/markdown` gets caught).
5. **MCP** - handshake via modern `server/discover` or legacy `initialize`
   (whichever the server supports), then `tools/list`. It reports the
   protocol version, the server name and the listed tool names and count.
6. **Consistency** - the caller-specific tool card agrees with `tools/list`
   on each tool's name, `inputSchema`, `outputSchema` and `annotations`. The
   guide names only tools that exist. The connection card advertises the
   selected endpoint and supports the negotiated protocol.

**Doctor never calls a tool.** Its only MCP requests are the handshake and
`tools/list`. The report records `toolCalls: 0` and the HTTP fixture counts
actual handler invocations.

### Reading tool mismatches

`mcp.tools-list` requires a successful JSON-RPC reply and a tools array.
Doctor follows pagination for up to 20 pages within the normal time budget.
Missing arrays, malformed names, duplicate names, repeated cursors and
incomplete listings fail the check. A failed handshake or listing cannot
produce a passing card comparison.

`mcp.tool-card-matches` reports missing, extra and duplicate names and
identifies changed fields, such as `list_orders differs in annotations.readOnlyHint`.
It omits schema and annotation values. An explicit `false` differs from an
omitted hint. Doctor ignores tool order, JSON object key order and the order
of schema sets such as `required` and `enum`. It preserves positional arrays
such as `prefixItems` and literal arrays inside `const`. This is a structural
comparison. Doctor does not resolve references or prove schema equivalence.

### Compact response guidance

An assistant may read a tool description long before inspecting every input
field. If a tool offers [compact responses](efficiency.md), tell the assistant
when to request them. For example, put this sentence in the tool description
or the MCP server instructions.

> For quote_cart, prefer `"responseMode": "compact"` for totals and pickup
> groups. The default `"full"` includes images and extra product details.

After a successful listing, `mcp.compact-guidance` checks tools with a
top-level `responseMode` property offering both `full` and `compact` in an
`enum` or in `oneOf` or `anyOf` alternatives using `const`. The check is
absent when no tool matches. It reads the tool descriptions and the
instructions returned by `server/discover` or `initialize`. A hint in the
parameter description alone triggers a warning.

Doctor looks for the literal option or familiar English wording such as
“compact mode.” In shared instructions, put the tool name and recommendation
in the same sentence. This is a wording check. It cannot determine what
an assistant will choose. It makes no extra requests, names tools missing
guidance and leaves the normal warning exit behavior unchanged.

## Optional public page and browser checks

Use either option on its own or combine them. Both use the normal Doctor
deadlines, response limits, disabled surfaces, JSON schema and exit codes.

```ts
import { probeSite } from '@bdbrown4/agentgate';

const report = await probeSite('https://kitchen.example/', {
  frontDoor: true,
  origin: 'https://reader.example',
});
console.log(report.checks.filter(check => check.status === 'fail'));
```

Use `--front-door` when the public page supports negotiated Markdown.

| Check ID | What Doctor verifies |
| --- | --- |
| `front-door.links` | Initial HTML head, GET Link and HEAD Link advertise matching discovery URLs, relations, media types and one page Markdown alternate. Doctor ignores scripts, comments and unrelated preloads. |
| `front-door.markdown` | The same page handles GET and HEAD with `Accept: text/markdown`. Both HTML and Markdown vary by Accept. A blank body or an HTML fallback fails. |
| `front-door.tokens` | Matching positive integer `X-Markdown-Tokens` values on Markdown GET and HEAD. Omitting both yields a warning. No particular tokenizer is assumed. |
| `front-door.document.*` | The discovered guides, catalog, A2A card and both kinds of MCP cards return the expected type and nonempty content. JSON must parse and carry the expected top-level fields. |

Doctor reads plain HTML without running scripts or submitting forms. Its
HTML checks recognize common error pages and do not replace a browser or a
full schema validator. Rewritten guide and catalog paths can be discovered
through typed head or HTTP links.

Use `--origin https://reader.example` to compare two anonymous GETs to
each discovered public Markdown guide, llms.txt, AI Catalog, A2A card and
MCP connection card. The second request sends that value as the Origin
header. The destination stays the same. Neither request includes headers
from `--header`. The comparison excludes the caller-specific MCP tool
card, protocol POSTs, authenticated requests and the HTML guide.

Each `origin.*` check requires HTTP 200, matching final URLs and bodies,
and a readable response. For a different reader origin, the response must
allow that origin or `*` in `Access-Control-Allow-Origin`. A 200/403 split
is reported explicitly. Check the host and CDN policies for that document.
Doctor cannot identify which layer rejected the request. This is a direct
HTTP comparison of stable public documents. It does not run a browser,
exercise preflights or establish whether a specific crawler has access.

## Bounds and the origin policy

- Every request has a timeout (`--timeout`, default 5000 ms), and the whole
  run has a time budget (`maxDurationMs`, default 30 000 ms): each request's
  timeout is capped at the budget that remains, so a slow site cannot stretch
  one probe into an unbounded run. Once the budget is spent, further requests
  surface as fetch failures in the report.
- Only run Doctor against a starting URL you trust. It can be a local
  development server. By default, all discovery stays on that origin.
- Redirects are capped at three by default. With `--allow-cross-origin`,
  other origins must use public HTTPS. This applies to catalog entries,
  redirects, cards and MCP requests. The Node HTTPS transport checks the
  literal IP or every DNS answer as the socket connects. A private or mixed
  address response stops the request. A destination refusal appears as
  `network.origin-bound`. Each redirect hop goes through the same checks.
  Doctor keeps custom headers on the original site and refuses cross-origin
  redirects carrying an MCP session. To check a local service on another
  port, run Doctor directly against its own URL.
- Response bodies are capped (512 KiB by default) and read through a bounded
  reader. HTML discovery skips inert blocks in a forward scan. An unclosed
  script, style, template or comment hides the remaining markup.

## Options

| CLI | `DoctorOptions` | Default | Notes |
| --- | --- | --- | --- |
| `--json` | - | off | Machine-readable report |
| `--timeout <ms>` | `timeoutMs` | `5000` | Per request |
| - | `maxDurationMs` | `30000` | Whole run (API only) |
| `--header "name: value"` | `headers` | none | Repeatable. Applies to normal requests on the site origin. |
| `--front-door` | `frontDoor` | `false` | Verify initial discovery, Markdown and public document content |
| `--origin <origin>` | `origin` | none | Compare anonymous reads using an HTTP(S) origin without paths or credentials |
| `--allow-cross-origin` | `allowCrossOrigin` | `false` | Permit discovery and redirects to other public HTTPS origins on Node |
| `--expect-tools a,b` | `expectedTools` | none | Names that must be in `tools/list` |
| `--disable mcp,a2a,...` | `disabledSurfaces` | none | Skip checks for surfaces you do not run |

Surfaces: `mcp`, `a2a`, `llmsTxt`, `aiCatalog`, `guides`.

## Reading the report

Checks carry a stable `id` (scripts may assert on it), a `status`
(`pass` | `warn` | `fail` | `skip`), `expected`, `observed`, the
`discoverySource` where relevant, and a `remediation` line for failures.

Some checks are conditional and simply do not appear when they do not apply:
the A2A card, the guide consistency check, the connection-card check and the
tool-card comparison only run when the corresponding document was discovered,
and everything about a disabled surface is `skip`, never `fail`.

The healthy SDK fixture's report is saved in
`test/fixtures/doctor-baseline.json` (URL, port, timing and version stripped),
so a change in check ids, statuses or discovery sources shows up as a diff in
`test/doctor.test.ts`.
