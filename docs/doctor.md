# AgentGate Doctor

`agentgate doctor <site-url>` checks a deployed site over HTTP: does it
advertise its agent interfaces, do the advertised documents answer, do they say
the same thing, and can an MCP client actually connect and list tools?

```bash
npx agentgate doctor https://kitchen.example
npx agentgate doctor https://kitchen.example --json
npx agentgate doctor https://kitchen.example --header "authorization: Bearer $AGENT_KEY"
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
6. **Consistency** - the caller-specific tool card and `tools/list` agree; the
   guide names only tools that exist; the standard connection card's
   `protocolVersion` is among its `supportedProtocolVersions`.

**Doctor never calls a tool.** It sends handshake and list requests only, and
the report records `toolCalls: 0` by design; the SDK fixture counts tool
handler invocations to prove it (`test/doctor.test.ts`).

## Bounds and the origin policy

- Every request has a timeout (`--timeout`, default 5000 ms), and the whole
  run has a time budget (`maxDurationMs`, default 30 000 ms): each request's
  timeout is capped at the budget that remains, so a slow site cannot stretch
  one probe into an unbounded run. Once the budget is spent, further requests
  surface as fetch failures in the report.
- Redirects are capped (3 by default) and a redirect to another origin is
  refused unless you pass `--allow-cross-origin`: discovery stays on the site's
  origin. A violation is reported as `network.origin-bound`.
- Response bodies are capped (512 KiB by default) and read through a bounded
  reader.

## Options

| CLI | `DoctorOptions` | Default | Notes |
| --- | --- | --- | --- |
| `--json` | - | off | Machine-readable report |
| `--timeout <ms>` | `timeoutMs` | `5000` | Per request |
| - | `maxDurationMs` | `30000` | Whole run (API only) |
| `--header "name: value"` | `headers` | none | Repeatable; sent on every request (auth) |
| `--allow-cross-origin` | `allowCrossOrigin` | `false` | Follow redirects off the origin |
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
