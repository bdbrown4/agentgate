# AgentGate Doctor

Choose the check that matches how your client connects.

| What you have | Where to start |
| --- | --- |
| A public HTTPS page | [Run a hosted check](#run-a-hosted-check) |
| Python, .NET, Go or Rust | [Run native Doctor](native-doctor.md) as a library or local command |
| A local HTTP endpoint or private website | [Run Doctor locally](#run-doctor-locally) with the site URL |
| A command and arguments in your MCP client | [Check a local stdio server](#check-a-local-stdio-server) with the CLI |
| Expected search hits and negative controls | [Check search quality](search-quality.md) offline or with a reviewed local MCP tool |
| An expected result from a local tool | [Run functional cases over stdio](#run-functional-cases-over-stdio) with CLI 3.11.0 or later |

The command examples below use the TypeScript CLI and hosted checker.
You can replace `npx @bdbrown4/agentgate doctor` with
`agentgate-doctor-py`, `agentgate-doctor-dotnet`, `agentgate-doctor-go` or
`agentgate-doctor-rs` for a local URL check. These [native engines](native-doctor.md)
also implement stdio cases, cross-origin checks, storefront and UCP
inspection, registry lookups and release baselines in their own languages.
The hosted browser form is a separate service with stricter limits.
Website checks, the hosted browser form and `probeSite` only inspect
discovery and metadata. The local stdio CLI also defaults to zero tool calls.
Only the combination of `--stdio`, `--cases` and `--allow-tools` enables calls.

## Check search quality

Save the ranked IDs your application returned for each query. [Search quality](search-quality.md)
compares them with expected IDs, checks for empty or partial results and
flags duplicates, unexpected hits and late matches. Include cases where
nothing should match. The offline check reads a single local file.

```sh
npx @bdbrown4/agentgate doctor --search-quality menu.json --json
```

Use TypeScript 4.4.0 or Connect 1.4.0 and later. A separate local stdio
plan can score the actual structured results from a reviewed tool.

## Run a hosted check

[Open Doctor](https://bdbrown4.github.io/agentgate/doctor/) and choose **Run live
example** to check the Mentor Kitchen Supply catalog. You should see three
assessments pass, three tools listed and zero tool calls. To check a site you
manage or have permission to test, enter its public homepage and select
**Run check**. The site can use any SDK.

Use a domain or the final HTTPS page URL, including any project path.
Doctor adds HTTPS to bare domains and removes section anchors. Use the
HTML page where a visitor would start. Leave out query strings, sign-in
details and private addresses.

The hosted service checks the page, its negotiated Markdown and the
same-origin discovery links it publishes. It can list public tools on an
advertised MCP server. It skips guessed routes, redirects and servers on
other origins. A skipped connection means Doctor couldn't verify it.
An anonymous request may be refused by design.

Open **Technical checks** for supporting evidence. **Copy summary**
and **Save JSON** include the checked URL. Review it before sharing. This
short report is separate from the CLI's full JSON format.

Only running a check sends the URL to the hosted service. It keeps
short-lived traffic counters in memory and saves no reports. The hosting
provider and the site you check may keep request logs. The service accepts
no credentials. Use the CLI for private pages or authenticated checks.

## Run Doctor locally

Select **Build a private CLI command** to keep the input in your browser.
Select **Domain root** to check root discovery separately. The CLI can also
look at conventional paths, storefront markup and the registry. Copy the
command and run it in your terminal.

```bash
npx @bdbrown4/agentgate doctor https://kitchen.example
npx @bdbrown4/agentgate doctor https://kitchen.example --json
npx @bdbrown4/agentgate doctor https://kitchen.example --front-door --origin https://reader.example --json
```

For comparisons across releases, [capture and compare a baseline](release-review.md).
Ordinary Doctor JSON records tool names and counts. It cannot reconstruct a
historical schema or verify the gateway's private policy.

### Check what a signed-in caller can see

Run an anonymous check first. Then ask your secret manager to put a
short-lived, read-only token in `AGENT_KEY`. Pass the variable's name to
Doctor. The CLI builds `Authorization: Bearer <token>` from that value,
keeping the token out of command arguments. Keep the resulting inventory private.

Use a CLI whose help lists `--bearer-env`. Older TypeScript releases can
ignore that option and give you an anonymous report. To test the current
TypeScript implementation from a checkout, start at the repository root.

```sh
npm ci
npm run build
node sdks/typescript/bin/agentgate.js doctor --help
node sdks/typescript/bin/agentgate.js doctor https://kitchen.example \
  --bearer-env AGENT_KEY --expect-tools get_order --json
```

Replace `get_order` with a tool available only to the intended caller.
`--expect-tools` requires that name to appear in `tools/list`. Doctor
sends no order request. A public tool appearing in both reports tells you
little about whether the site recognized this identity.

Use HTTPS. For an HTTP test on your machine, use `127.0.0.1` or `[::1]`.
Doctor refuses credentials on `http://localhost`. An ordinary check can send
the token to several paths on the starting origin. To limit credential use
to a pinned MCP endpoint and its tool card, see the
[authenticated baseline workflow](release-review.md).

## Check a local stdio server

The Node CLI has supported local metadata checks since 3.10.0. A desktop client can start
an MCP server as a subprocess and exchange JSON-RPC over its standard
input and output. Its project website may have no remote MCP endpoint.
Checking the website tells you about that page. To inspect the local
server, use its startup command.

**Only run a program you trust.** This starts real code under your OS
account, in your current directory. A package runner may download software,
and the server itself may open a browser, access files or contact a network
on startup. Doctor sends no `tools/call` by default. It cannot isolate the executable.
Use an installed copy and a disposable environment for first-time checks.
Never paste an unreviewed command from a website or a server response.

For a client configured with `"command": "node"` and
`"args": ["./server.mjs", "--profile", "demo"]`, run

```sh
npx @bdbrown4/agentgate doctor --stdio -- node ./server.mjs --profile demo
```

Put Doctor flags **before** the separator. Every argument **after** it
belongs to the server. The following check requires two tools and prints a
machine-readable report.

```sh
npx @bdbrown4/agentgate doctor --stdio --json --expect-tools search,lookup -- node ./server.mjs
```

| Option | Effect |
| --- | --- |
| `--legacy` | Start with `initialize` when older servers close on an unknown first request. |
| `--timeout 10000` | Set a per-request timeout in milliseconds, including startup on the first request. The default is 5000. Allowed values are 1 through 120000. |
| `--env NAME` | Pass an existing environment variable by name. Repeat for each extra variable. Keep secrets out of command arguments. |
| `--expect-tools a,b` | Require those names in the complete listing. This grants no permission to call them. |
| `--search-quality menu.json` | [Score captured results offline](search-quality.md). Use this flag first. Only `--json` can follow the file. |
| `--cases ./cases.json` | Load [functional cases](#run-functional-cases-over-stdio) from a local file. Requires `--allow-tools` and CLI 3.11.0 or later. |
| `--allow-tools a,b` | Authorize only the exact set of names in the case file. Requires `--cases` and CLI 3.11.0 or later. |
| `--json` | Return a local report with `transport` set to `stdio`, checks, tool names and the number of `tools/call` requests sent in `toolCalls`. |

Doctor launches the command directly without a shell. Pass literal arguments
individually. On Windows, bare `npx` and `npx.cmd` use the npm JavaScript
entry beside Node. For custom installations, call `node` with the full
path to the server's JavaScript entry point. The child receives a
[small set of platform variables](native-doctor.md#child-process-environment)
including the executable path and home directory. It can still read files
in that directory. Use `--env LANG` to forward an existing locale setting.
Doctor never takes a command from a URL, imports your MCP client
configuration or sends the command to the hosted service.

### Read the local result

1. Doctor probes `server/discover` using MCP 2026-07-28. If the server
   offers only older revisions and Doctor recognizes one, it attempts
   `initialize` in the **same** process. An unsupported method or a silent
   probe can trigger the same fallback. After legacy initialization it
   sends `notifications/initialized`. A malformed version list fails inspection.
   `--legacy` skips the probe.
2. If the server advertises tools, Doctor follows listing cursors and checks
   names, input and output schema structure, descriptions, annotation
   types and compact-response guidance.
   An absent tools capability skips listing and fails an explicit expectation.
3. A metadata pass confirms what the server advertises to this caller.
   It cannot establish that a tool works, that its declared hints are accurate
   or that its outputs match its schema. Structural checks leave schema
   references and patterns unevaluated.

Starting in 3.11.0, Doctor groups local tools by their declared hints. For example,
`7 marked read-only, 0 with other hints, 25 using MCP defaults` passes.
Omitting optional hints uses MCP's conservative defaults. Explicitly
setting both `readOnlyHint` and `destructiveHint` to true raises a warning.
Malformed annotation fields fail the check. A hint never authorizes a call.

Local reports omit command arguments, environment values, stderr, raw error
messages and schema bodies. Tool names can still be sensitive. Review them
before sharing. Exit codes are `0` for success including warnings, `1` for
failed checks, and `2` for invalid arguments or an incomplete run.

The server reads UTF-8 JSON-RPC from stdin and writes one UTF-8 JSON-RPC
message per line to stdout. Direct server logs to stderr. A startup banner
on stdout can invalidate the handshake. Doctor caps each server line at
1 MiB and stdout at 8 MiB and 2,048 messages per run.
Listings are bounded to 20 pages and 4,096 tools. The overall request
budget is the greater of 30 seconds and twice the per-request timeout.
Doctor closes stdin and gives the process a short grace period before
attempting termination. A server can start independent background programs.

## Run functional cases over stdio

**Requires AgentGate CLI 3.11.0 or later.** Version 3.10.0 checks the
handshake and tool listing only. A functional case supplies the arguments
for a real `tools/call` request and the result you expect.

**Review the command, case file and arguments before running.** Use a
disposable profile and test account. A tool can change files, send data
or take other actions with the server's permissions. A timeout can leave
the outcome unknown. Check the target before running the case again.

### Try a local lookup

In an empty directory, install the two dependencies for the sample server.
The Doctor commands below use the published CLI through `npx`.

```sh
npm init -y
npm install --save-dev --save-exact @modelcontextprotocol/sdk@1.32.2 zod@4.6.7
```

Save this as `server.mjs`. It looks up a single in-memory record.

```js
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'sample', version: '1.0.0' });
server.registerTool('lookup', {
  description: 'Find a sample record by ID.',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
}, ({ id }) => ({
  content: [{ type: 'text', text: id === 'sample' ? 'Sample found' : 'Unknown ID' }],
}));
await server.connect(new StdioServerTransport());
```

Save this as `cases.json` alongside the server.

```json
{
  "cases": [
    {
      "tool": "lookup",
      "arguments": { "id": "sample" },
      "expect": { "textIncludes": "Sample found" }
    }
  ]
}
```

Run both commands in that directory. The first checks the listing. The second
authorizes one lookup and checks its result.

```sh
npx @bdbrown4/agentgate doctor --stdio --expect-tools lookup -- node ./server.mjs
npx @bdbrown4/agentgate doctor --stdio --cases ./cases.json --allow-tools lookup -- node ./server.mjs
```

The first report should show zero business tool calls. The second should
show one call and `pass mcp.case.1  lookup · expectations matched`.
To see a failure, change only `textIncludes` to `Different record` and run
the second command again. Doctor reports a text mismatch and exits with
code 1.

### Authorize and check the results

Put both flags before `--`. The comma-separated allowlist must equal the
distinct tool names in the file. For cases using `lookup` and `search`,
pass `--allow-tools lookup,search`. Wildcards, missing names and extra
names are rejected. Review every case, including repeated calls to one tool.

- Use a regular local UTF-8 JSON file up to 64 KiB with 1 to 20 cases.
  Symlinks, URLs and stdin are rejected. Use only the `cases` key at the
  top level. Each case must contain exactly `tool`, `arguments` and `expect`.
  Use an empty object for `arguments` when the tool takes no inputs.
  Integer values must be within JavaScript's safe integer range. Pass
  larger identifiers as strings when the tool's schema permits it.
- `textIncludes` requires a nonblank, case-sensitive literal within a single
  text part. `structuredContent` requires an exact match to a nonempty JSON
  object, including array order and all fields. Specify either or both.
  If you supply both, both must match.
- Doctor checks the file and allowlist before starting the server. It then
  checks the complete listing, any `--expect-tools` requirements and every
  case's arguments against the advertised input schema with the
  [built-in validator](validation.md). A failed check here prevents all calls.
- For the text and object checks above, Doctor stops at the first error, mismatch or
  timeout and never retries automatically. Each case reports `pass`, `fail`
  or `skip`. A skipped case sent no request.
- Add `--json` before `--` to read `toolCalls` and the individual checks
  in CI. The count includes requests sent even when a reply never arrives.
  Reports omit arguments, expected values and tool output. The server
  receives the arguments and may log them.

In a [search-only plan](search-quality.md#exercise-a-real-local-search), use
`expect.search` on every case. Each selected tool must advertise a read-only
hint without a destructive hint. A relevance miss is scored and the next
search runs. Errors, malformed results and timeouts still stop the batch.

## Three MCP assessments

For website checks, the terminal report, `--json` and `probeSite(url, options?)` answer three
questions about the same endpoint. Each assessment uses responses Doctor
already collected. **Website checks never call a business tool.**

| Assessment | What to look for |
| --- | --- |
| **Machine-readable discovery** | Can a client follow a typed link in the initial HTML head or HTTP `Link` header, or a linked catalog or server card, to the endpoint? A plain anchor or a guess at `/mcp` provides weaker evidence. |
| **Text-only discoverability** | Does the full endpoint URL appear in the initial HTML body text or the negotiated homepage Markdown? A reader may discard metadata and link destinations. Doctor reports `llms.txt` separately because a reader has to fetch it first. |
| **Connection readiness** | Did the MCP handshake and the complete `tools/list` succeed for this caller? An empty list is valid. A server without a tools capability returns `no-tools`. Use `--expect-tools` to require specific tools. |

### A working server that a reader could miss

Suppose your homepage advertises `<link rel="mcp" href="/mcp">` and the
server returns a valid tool list. Machine-readable discovery and connection
readiness can both pass while text-only discoverability warns. A fetcher
that keeps only body text loses the link.

Try adding a short line to your existing connection details or near the
start of your homepage Markdown.

> To connect an MCP client, use https://kitchen.example/mcp.

Run Doctor again with `--front-door` if you serve Markdown. A client may
still require a user or administrator to add the server or approve access.
Doctor cannot predict which site a particular assistant will choose.

To compare client behavior, [run a controlled discovery experiment](https://bdbrown4.github.io/agentgate/docs/discovery/#check-what-a-client-actually-does).
To measure traffic on a deployed gateway, [count MCP operations](mcp-analytics.md)
and label your probes separately. To verify an actual quote and its effect
on inventory, [run a contract test](contract-testing.md) with isolated data.

### Read the assessments in code

```ts
import { probeSite } from '@bdbrown4/agentgate';

const { assessments } = await probeSite('https://kitchen.example/', { frontDoor: true });
console.log(assessments.machineReadable.status, assessments.connection.status);
console.log(assessments.textOnly.html, assessments.textOnly.markdown, assessments.textOnly.llmsTxt);
```

Each assessment has a `status` (`pass`, `warn`, `fail` or `skip`), a
`summary` and optional `guidance`. The shared `assessments.clientNote` explains
what depends on the client. If you read saved reports from older versions,
check for `assessments` before accessing its fields.

`machineReadable.signals` lists the discovery paths Doctor found. Look for
`head-metadata`, `http-header`, `ai-catalog` or `server-card`.
Doctor follows same-origin `rel="mcp"` and `rel="ai-catalog"` links even
when you host those routes at custom paths. Discovery can pass while the
advertised server is offline. Check readiness to see whether it answered.

`textOnly` passes when either homepage representation contains the absolute
URL. A path, a link destination or an address in `llms.txt` alone earns a
warning. Read `html`, `markdown` and `llmsTxt` separately. Doctor estimates
what survives text extraction without running scripts or loading stylesheets.
Each reader can handle links, formatting and truncation differently.

| Value | Evidence for the selected endpoint |
| --- | --- |
| `url` | The absolute URL appears in the text. |
| `path` | A root-relative path such as `/mcp` needs the site origin. |
| `link` | The destination appears only in a link. |
| `none` | Doctor found no matching pointer in the text it checked. |
| `unavailable` | Doctor could not read a usable representation. |
| `skip` | Doctor did not inspect this source. For example, `markdown` requires `--front-door`. |

Use `connection.outcome` to decide what to do next.

| Outcome | Next step |
| --- | --- |
| `ready` | Check `report.tools.listed` for the tools this caller can see. |
| `unauthorized`, `forbidden` | HTTP 401 or 403 blocked the handshake or listing. Check the caller’s credentials and permissions. For a bearer token, [use an environment variable](#check-what-a-signed-in-caller-can-see). |
| `handshake-failed`, `listing-failed` | Inspect `mcp.handshake` or `mcp.tools-list` for the failing step. |
| `disabled`, `off-origin`, `no-endpoint`, `incomplete` | Readiness is unverified. Review the enabled surfaces, origin policy and discovery results. |

Assessments reuse the responses from the detailed checks. Doctor does
not make a second set of requests or count the assessments in `summary`.
The detailed checks still determine `ok` and the CLI exit code.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The run completed and no check failed (warnings and skips are fine) |
| `1` | The run completed but at least one check failed |
| `2` | Invalid usage or an incomplete run, such as an exhausted time budget |

When a report exists, `--json` prints one versioned JSON document
(`schemaVersion: 1`) on stdout. Parse it even on failure. A missing
environment variable, conflicting flags or another usage error can end the
command before there is a report. Read stderr if stdout is empty. An
initial stdio discovery timeout can recover through `initialize`.

## What it checks

1. **Homepage** - reachable, 200, HTML.
2. **Discovery** - for each destination (agent guide, Markdown guide, llms.txt,
   AI Catalog, MCP endpoint, MCP tool card, A2A agent card) it records *where*
   the link came from. Sources include `body-link`, `head-metadata`,
   `http-header`, `ai-catalog` and `conventional-fallback`. The individual
   homepage link checks specifically look for a server-rendered `<a href>`.
   They can warn about metadata-only links even when machine-readable
   discovery passes. Doctor flags links that require JavaScript and tries
   conventional paths when nothing is advertised. An explicit MCP link
   or the conventional endpoint outranks an ordinary link to a guide
   such as `/docs/mcp`. The latter can still be a custom endpoint if
   the page marks it with `rel="mcp"`.
3. **Destinations** - Doctor checks each discovered URL. An advertised MCP
   endpoint can answer GET with 400, 401, 403, 405 or 406. A 404 or 5xx fails
   the fetch check. When the local CLI tries an unadvertised conventional
   MCP route from a nested page, it tries the page-relative path first.
   A direct 404 there allows a second check at the origin’s `/mcp`. A 405
   at the probed URL qualifies for a handshake unless
   the server sends an `Allow` header that excludes `POST`. Some servers
   omit the header. This counts as a conventional fallback.
   Only the handshake and tool listing establish connection readiness.
   The hosted check continues to use advertised routes.
4. **AI Catalog** - the document parses, and every entry's media type matches
   what its URL actually serves (this is how a `text/plain` llms.txt entry
   pointing at `text/markdown` gets caught).
5. **MCP** - Doctor first tries `server/discover`. A supported legacy offer
   or refusal can lead to `initialize`. An HTTP 200 reply needs a valid
   JSON-RPC response with the matching request ID, even for an error.
   Python, .NET, Go and Rust stop on HTTP 401 or 403. TypeScript also
   tries legacy initialization at the same endpoint when discovery alone
   is denied. A successful legacy handshake supersedes that denial.
   After legacy initialization, Doctor sends
   `notifications/initialized` with the negotiated version and any valid
   session ID. It requests `tools/list` only when the server declares
   that capability.
6. **Consistency** - the caller-specific tool card agrees with `tools/list`
   on each tool's name, `inputSchema`, `outputSchema` and `annotations`. The
   guide names only tools that exist. The connection card advertises the
   selected endpoint and supports the negotiated protocol.

For URL checks, Doctor sends MCP requests only for the handshake and `tools/list`. The
report records `toolCalls: 0` and the HTTP fixture counts actual handler
invocations.

For an event stream, Doctor skips empty priming events and notifications,
reads through the matching JSON-RPC response and closes the stream. The
response size limit includes the bytes before that reply. A server can
serve resources or prompts without tools. In that case the connection
outcome is `no-tools` and listing is skipped. With `--expect-tools` the
expectation fails and the process exits with code 1. A declared tools
capability with a successful empty list is a separate, ready connection.

### Reading tool mismatches

`mcp.tools-list` requires a successful JSON-RPC reply and a tools array.
Doctor follows pagination for up to 20 pages and 4,096 tools within the
normal time budget. Modern listings must include a nonnegative integer
`ttlMs` and a `cacheScope` of `public` or `private`. Doctor checks nested
schema shapes even when the server and card contain the same mistake.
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
from `--header` or `--bearer-env`. The comparison excludes the caller-specific
MCP tool card, protocol POSTs, authenticated requests and the HTML guide.

Each `origin.*` check requires HTTP 200, matching final URLs and bodies,
and a readable response. For a different reader origin, the response must
allow that origin or `*` in `Access-Control-Allow-Origin`. A 200/403 split
is reported explicitly. Check the host and CDN policies for that document.
Doctor cannot identify which layer rejected the request. This is a direct
HTTP comparison of stable public documents. It does not run a browser,
exercise preflights or establish whether a specific crawler has access.

## Inspect a UCP business profile

Local `--front-door` checks include `front-door.ucp`. Doctor makes one
anonymous GET to `/.well-known/ucp` at the supplied site's origin, even
when the page lives under a subpath. Run
`npx @bdbrown4/agentgate doctor https://shop.example --front-door --json`
and look for the check ID in `checks`. Use `--disable ucp` to omit this
request. Hosted Doctor only follows published discovery links and skips
this probe.

| Result | How to read it |
| --- | --- |
| `skip` | Doctor found no public profile. An unadvertised 404 or HTML fallback is normal on a site without UCP. |
| `pass` | The business profile passed structural checks. The report lists its revision, capability declaration count and transport types. |
| `warn` | Doctor found a dated revision outside the two it knows how to inspect. |
| `fail` | An advertised profile was unavailable, or the response had an invalid media type, JSON or declaration. |

Doctor checks the service bindings, payment handler IDs, capability
declarations, schema URL authorities, older profile links and basic
public-key fields. The [August 2026 business profile](https://ucp.dev/2026-08-25/specification/overview/)
requires a schema URL for each capability. The
[April 2026 profile](https://ucp.dev/2026-04-08/specification/overview/)
allows it to be omitted. Individual components can carry their own versions.

The probe ignores caller headers and refuses redirects, even with
`--allow-cross-origin`. It never fetches referenced profiles, schemas or
service endpoints. A pass leaves signature verification, full schema
validation, merchant eligibility and live transactions untested.

## Check a storefront before JavaScript runs

Use `--storefront` on a catalog or product URL. Start with the
[Mentor Kitchen Supply demo](https://bdbrown4.github.io/agentgate/demo/).
The static site publishes a [Markdown catalog](https://bdbrown4.github.io/agentgate/demo/catalog.md),
an AI Catalog and a short guide. Its gateway runs inside the browser.
Skip the remote services and gateway guides for this example.

Choose **Use demo shop** in the builder to reproduce the saved sample
report with this command. Editing the URL restores your previous settings.

```sh
npx @bdbrown4/agentgate doctor https://bdbrown4.github.io/agentgate/demo/ --storefront --disable mcp,a2a,guides
```

On a shop with a remote gateway and content negotiation, keep the ordinary
discovery checks and combine both options. The six extra findings appear
in `checks`. The three MCP assessments keep their existing meaning.

```ts
import { probeSite } from '@bdbrown4/agentgate';

const report = await probeSite('https://shop.example/products/', {
  storefront: true, frontDoor: true,
});
console.table(report.checks.filter(check => check.id.startsWith('storefront.')));
```

| Check ID | What a pass means |
| --- | --- |
| `storefront.catalog` | The initial HTML contains valid JSON-LD with named `Product` or `MenuItem` entries. Doctor follows nested objects, arrays and `@graph` inside the document. |
| `storefront.offers` | Each item has inline `Offer` data with nonnegative price, a three-letter uppercase currency and recognized Schema.org availability. |
| `storefront.text` | Up to the first 25 distinct names appear in the visible text of the HTML response. |
| `storefront.markdown` | The first advertised Markdown alternate returns readable `text/markdown` containing the same sampled names. Doctor checks the HTML head first, then HTTP `Link`. |
| `storefront.checkout` | The page includes an English checkout instruction such as “Before checkout, choose a pickup date.” |
| `storefront.webmcp` | At least one declarative form appears. Forms have unique tool names, descriptions, named and described fields, a submit control and no `toolautosubmit`. |

Malformed JSON-LD and a broken advertised Markdown document fail the
run. Missing signals, incomplete offers, differences in sampled names and
automatic form submission prompt a warning. Checks that need a product
sample can be skipped. When availability is genuinely unknown, for example
with [an empty pickup schedule](storefront.md), keep it unspecified.

The storefront check reads the linked alternate without caller headers.
It uses the same deadlines, redirect limits, response caps and origin rules
as other checks. A static `.md` file works without `--front-door`. That
separate option tests negotiation on the page URL itself.

Treat these checks as clues. Text extraction ignores common hidden content
and cannot evaluate CSS or client rendering. Doctor compares names, without
verifying live prices, stock or the completeness of the inventory. It
never resolves external JSON-LD contexts, loads images, submits a form,
starts checkout or exercises a browser's WebMCP implementation. Test those
interactions separately in a browser with sample data.

## Bounds and the origin policy

- The default timeout is 5 seconds per request and 30 seconds for a website
  check. The TypeScript client caps each request at the remaining budget.
  Once that budget runs out, further requests appear as fetch failures.
- Start with an HTTP(S) page that you operate or have permission to test.
  Leave credentials, query strings and fragments out of the URL. A local
  development server is a valid target. Treat the CLI and library as
  operator tools. Passing an arbitrary visitor's URL would let the visitor
  select the starting origin, including an internal service.
- Redirects are capped at three by default. With `--allow-cross-origin`,
  other origins must use public HTTPS. This applies to catalog entries,
  redirects, cards and MCP requests. The Node HTTPS transport checks the
  literal IP or every DNS answer as the socket connects. A private or mixed
  address response stops the request. A destination refusal appears as
  `network.origin-bound`. Each redirect hop goes through the same checks.
  A redirect that leaves the starting origin drops caller headers for the
  rest of that redirect chain, even if it returns to the original site.
  To check a local service on another port, give Doctor that service's URL.
- A legacy MCP session belongs to the selected MCP endpoint's origin.
  Doctor rejects a session ID returned after a redirect to a different
  origin. It also refuses to forward an established session across origins.
  An ID must be 1–2048 printable ASCII characters without spaces. An
  absent header allows a stateless reply. An empty header is invalid.
- Public UCP profiles, the separate storefront Markdown alternate,
  `--origin` comparison requests, domain-root checks and registry lookups
  omit caller credentials. A negotiated Markdown response on the original
  page can still reflect the caller's identity.
- Response bodies are capped (512 KiB by default) and read through a bounded
  reader. HTML discovery skips inert blocks in a forward scan. An unclosed
  script, style, template or comment hides the remaining markup.

## Domain and registry discovery

Test a client that starts with a domain and one that already knows a
server name. These checks are independent of the three assessments.

```sh
npx @bdbrown4/agentgate doctor https://shop.example.com/api/ --domain-root
npx @bdbrown4/agentgate doctor https://shop.example.com/api/ --registry com.example.shop/storefront
```

- `domain-root.mcp` compares the selected MCP URL against public
  Streamable HTTP remotes found through `/.well-known/ai-catalog.json`
  at the origin root. It reads inline cards and up to eight distinct
  linked cards without caller headers. A working compatibility alias
  alone produces a warning when catalog discovery is enabled.
- `domain-root.alias` checks `/.well-known/mcp/server-card.json`
  separately. A missing alias (404) is skipped. An inconsistent alias
  warns. The hyphenated `/.well-known/mcp-server-card.json` is a
  separate tool inventory.
- `registry.mcp` sends the exact name to the official registry's
  `/v0.1/servers/{encodedName}/versions/latest` endpoint. It checks
  that the listing is active and includes the selected Streamable HTTP
  URL. Missing or inconsistent records fail this opt-in check. The
  lookup sends no site credentials, follows no redirects and never
  chooses the MCP endpoint. The npm CLI uses Node for this request. Every
  [native Doctor](native-doctor.md) uses its own HTTP client. The registry
  lookup works independently of `--allow-cross-origin`.

Combine both flags for a deployment check. Disabling MCP skips these
checks. See [MCP Registry](mcp-registry.md) to generate and review a
remote server listing.

## Options

These options apply to URL checks. The [stdio options](#check-a-local-stdio-server)
are separate.

| CLI | `DoctorOptions` | Default | Notes |
| --- | --- | --- | --- |
| `--json` | - | off | Machine-readable report |
| `--timeout <ms>` | `timeoutMs` | `5000` | Per request. The CLI accepts integer milliseconds from 1 through 120000. |
| - | `maxDurationMs` | `30000` | Whole run (API only) |
| - | `maxRedirects` | `3` | Redirects per request (API only) |
| - | `maxResponseBytes` | `524288` | Bytes per response (API only) |
| `--bearer-env NAME` | `headers` | none | Read the token from a named environment variable. In code, set the complete Authorization header. |
| `--header "name: value"` | `headers` | none | Repeat for distinct keys. The portable choices are Authorization and X-API-Key. CLI values can appear in process lists. |
| `--front-door` | `frontDoor` | `false` | Verify initial discovery, Markdown and public document content |
| `--storefront` | `storefront` | `false` | Inspect storefront markup and the linked Markdown catalog |
| `--domain-root` | `domainRoot` | `false` | Check anonymous root discovery independently of the starting path |
| `--registry <namespace/name>` | `registry` | none | Compare the exact official registry listing with the selected MCP URL |
| `--origin <origin>` | `origin` | none | Compare anonymous reads using an HTTP(S) origin without paths or credentials |
| `--allow-cross-origin` | `allowCrossOrigin` | `false` | Permit discovery and redirects to other public HTTPS origins on Node |
| `--expect-tools a,b` | `expectedTools` | none | Names that must be in `tools/list` |
| `--disable mcp,a2a,...` | `disabledSurfaces` | none | Skip checks for surfaces you do not run |

Supported surfaces are `mcp`, `a2a`, `llmsTxt`, `aiCatalog`, `guides` and
`ucp`. Pass one comma-separated list per option. A CLI check that disables
`mcp` cannot require `--expect-tools` or `--registry`. Use a single
Authorization source. Supplying both `--bearer-env` and an Authorization
header is a usage error.

## Reading the report

Checks carry a stable `id` (scripts may assert on it), a `status`
(`pass` | `warn` | `fail` | `skip`), `expected`, `observed`, the
`discoverySource` where relevant, and a `remediation` line for failures.

Some checks are conditional and simply do not appear when they do not apply:
the A2A card, the guide consistency check, the connection-card check and the
tool-card comparison only run when the corresponding document was discovered,
and everything about a disabled surface is `skip`, never `fail`.

The [TypeScript report fixture](../sdks/typescript/test/fixtures/doctor-baseline.json)
omits URL, port, timing and version. The [regression test](../sdks/typescript/test/doctor.test.ts)
compares check IDs, statuses and discovery sources. The
[cross-language fixtures](native-doctor.md#how-this-compares-with-the-typescript-doctor)
compare the five independent engines against the same local sites and servers.
