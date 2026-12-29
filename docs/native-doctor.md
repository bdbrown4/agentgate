# Native Doctor

A site can advertise the right endpoint to a program, hide that address from someone reading plain text, and still accept a valid MCP connection. Doctor reports those three observations separately. Each AgentGate Connect SDK includes its own inspection engine. Run it on a local machine or in CI with **no Node, npm, Docker or hosted checker**.

Use the command that fits your project. For example, a Rust application can use its own Doctor in a CI job against a Python staging service. A .NET application can capture a baseline and a Go job can compare it. No other language needs to be installed for either step.

These engines are versioned with [AgentGate Connect](connect.md) **1.4.0**. They work against sites and local MCP servers built with other SDKs. You can use Doctor without installing an AgentGate gateway.

A successful website check establishes what Doctor could find and list.
Use [MCP counters](mcp-analytics.md) to see whether calls arrive at your
gateway. Use [read-only contracts](contract-testing.md) and
[recovery tests](transactions.md) to exercise business operations in isolation.

## Pick a language

The following commands use a checkout of [the repository](https://github.com/bdbrown4/agentgate). For a packaged CLI, use the [install commands](https://bdbrown4.github.io/agentgate/docs/languages/#install-a-release). Start in the indicated directory. Replace `https://shop.example` with a site you operate.

| Directory | Run from source | Command once installed |
| --- | --- | --- |
| [Python](../sdks/python/README.md) | `python -m pip install .` then `python -m agentgate_connect https://shop.example` | `agentgate-doctor-py` |
| [.NET](../sdks/dotnet/README.md) | `dotnet run --project DoctorCli -- https://shop.example` | `agentgate-doctor-dotnet` |
| [Go](../sdks/go/README.md) | `go run ./cmd/agentgate-doctor-go https://shop.example` | `agentgate-doctor-go` |
| [Rust](../sdks/rust/README.md) | `cargo run --locked --bin agentgate-doctor-rs -- https://shop.example` | `agentgate-doctor-rs` |

The Python distribution name is `agentgate-connect`. The .NET library is `AgentGate.Connect`, and the companion .NET tool is `AgentGate.Connect.Doctor`. The Go module is `github.com/bdbrown4/agentgate/sdks/go`. Rust’s crate name is `agentgate-connect`. These are separate builds and release approvals. The TypeScript SDK keeps the npm name `@bdbrown4/agentgate`. For a source build, keep your library and Doctor on the same revision.

These executables also host the [standalone gateway](connect.md). For website or stdio inspection the native `doctor` subcommand is optional. For example, `agentgate-doctor-go doctor https://shop.example` and `agentgate-doctor-go https://shop.example` run the same Go engine. With the TypeScript CLI the subcommand is required.

### Check ranked search results

`agentgate-doctor-py doctor --search-quality menu.json --json` scores recorded IDs
without a network request. The [search quality guide](search-quality.md) shows
the same file in all five SDKs and a separate example using a disposable
local MCP server. A search-only plan records all relevance misses. It stops
on errors or malformed results. The normal website mode never calls tools.

### Check a site

Use any of the four commands above with the same flags.

```sh
agentgate-doctor-go https://shop.example --domain-root --front-door --storefront \
  --expect-tools quote_cart --json
```

Use the home or product page as the starting URL. The website mode inspects that page, published documents and MCP metadata. It never requests `tools/call`. Each engine implements its own HTTP client, JSON and event-stream handling, handshake and paginated tool listing.

| Assessment | Evidence | What to check when the signal is weak |
| --- | --- | --- |
| `machineReadable` | MCP links in HTML metadata, HTTP headers or a linked AI Catalog and card | Check the initial HTML and HTTP response before JavaScript executes |
| `textOnly` | The endpoint address in visible text or negotiated Markdown, plus separate evidence from `llms.txt` | Give a reader the absolute MCP URL in the Markdown page |
| `connection` | Handshake and tool-list outcome for the supplied caller | Check authentication, protocol support, endpoint selection and the server logs |

These checks cannot predict whether a model or client will choose, authorize or execute a tool.

### Inspect an authenticated inventory

First run the same URL without credentials. Then have your secret manager set `AGENT_KEY` to a short-lived token with the minimum scopes needed to see a staff tool. Supply the variable name to Doctor. It adds the `Bearer` prefix.

```sh
agentgate-doctor-py https://shop.example --bearer-env AGENT_KEY \
  --expect-tools get_order --json
```

Replace `get_order` with a name that is private to this caller. Compare `tools.listed` and `assessments.connection` with the anonymous result. A matching name confirms inventory visibility. This check never reads an order. Read the [credential boundaries](#targets-redirects-and-credentials) before using a real site.

### Inspect an executable

```sh
agentgate-doctor-rs --stdio --expect-tools lookup --json -- ./my-mcp-server
```

Everything after `--` is a trusted executable and literal arguments. Running an executable can install software, open a browser or change files before answering a single message. Review it first. A child has the operating system permissions of the launching account. Use an isolated environment for unfamiliar programs.

On Windows only, a bare `npx` or `npx.cmd` invokes the npm JavaScript entry point next to the first `node.exe` on an absolute PATH entry. Arguments stay literal. The launcher does not interpret batch scripts. An MCP server packaged for Node still needs Node and its own dependencies. Native Doctor itself has no such requirement. Prefer an absolute executable and reviewed version for repeatable checks. A package launcher can contact a registry or install software even in metadata-only mode.

By default the local client tries `server/discover` for `2026-07-28`. It can fall back to `initialize` on a compatible legacy version offer, a discovery refusal or a silent discovery probe. Use `--legacy` to start directly with `initialize` if the process would quit after an unsupported method. The engines recognize `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. They send `notifications/initialized` after a legacy handshake. If the server declares tools, Doctor lists them, checks schema shapes, reviews annotations and looks for compact response guidance.

A tool without hints uses the protocol defaults. A contradictory pair such as read-only and destructive prompts a warning. These hints never authorize a call.

### Child process environment

Doctor launches the executable directly. It passes the following variables when set. The process runtime may add its own values.

| Platform | Variables inherited by default |
| --- | --- |
| POSIX | `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `TMPDIR`, `USER` |
| Windows | `APPDATA`, `COMSPEC`, `HOMEDRIVE`, `HOMEPATH`, `LOCALAPPDATA`, `PATH`, `PATHEXT`, `PROGRAMFILES`, `SYSTEMROOT`, `TEMP`, `TMP`, `USERPROFILE`, `WINDIR` |

Locale variables such as `LANG`, `LC_ALL` and `LC_CTYPE` require explicit opt-in. If the child needs your existing `LANG` setting, run this after setting it in the parent environment.

```sh
agentgate-doctor-go --stdio --env LANG --json -- ./my-mcp-server
```

Repeat `--env NAME` for each additional variable. Values beginning with `()` are excluded. Avoid forwarding secrets to a process that does not need them. `--bearer-env` applies to website requests only.

The child reads one UTF-8 JSON-RPC message per line from stdin. It writes protocol replies to stdout and diagnostics to stderr. A progress banner on stdout can break the inspection. The Doctor command uses its own stdout for the report. It closes the child's input when the run ends and attempts to stop remaining processes. A detached program may outlive its parent.

### Verify a result on purpose

Only use functional cases with a trusted, disposable local server. Save this example as `cases.json` for a tool named `lookup` that accepts a string ID and returns this exact structured object.

```json
{
  "cases": [
    {
      "tool": "lookup",
      "arguments": {"id": "sample"},
      "expect": {"structuredContent": {"available": 12}}
    }
  ]
}
```

```sh
agentgate-doctor-dotnet --stdio --cases cases.json --allow-tools lookup \
  --json -- ./my-mcp-server
```

1. Review all arguments and side effects. Even a tool with `readOnlyHint` can change state.
2. The list supplied to `--allow-tools` must equal the set of tool names in the file. Wildcards, repeated allowlist names, duplicate JSON keys and missing expectations fail before launch. In stdio mode only `--env` can repeat.
3. Doctor validates **all** cases against the listed tools before sending the first call. A missing tool, rejected argument or unsupported constraint stops the batch.
4. Cases run in order. `textIncludes` tests a literal substring in a text block. `structuredContent` requires an exact, nonempty object. Supplying both requires both to match. Doctor checks every content block, including images, audio, resources and resource links. A malformed block, error or mismatch stops further calls. Doctor never retries a tool call. Check `toolCalls` before running the batch again after a timeout.

Use one regular UTF-8 JSON file no larger than 64 KiB with 1–20 cases. The engines use the same [bounded validator](validation.md) as their own gateways for the complete argument preflight. You can test a schema that uses a local `$ref`, `oneOf`, `allOf`, `anyOf`, a supported format or an accepted pattern. Remote references never trigger a fetch. Unsupported assertion keywords or patterns and exhausted work budgets prevent dispatch. Unknown format names are annotations in the default mode.

An ordinary listing inspection checks schema structure. It never evaluates a generated tool call. For example, Doctor can list a tool with a string pattern without testing a value against the pattern. An authorized test case has actual arguments, so the constraint applies. Keep the input schema, allowed tool names, credentials, arguments and expected output under review together.

## Use the library

All four examples inspect the same local [Connect bakery](connect.md). With a different server, change the expected name and disabled surfaces. Printing the report is optional.

### Python

```python
import asyncio
from agentgate_connect import Doctor

doctor = Doctor(
    expect_tools=("bakery__quote_cart",), disable=("a2a", "ucp"),
    domain_root=True, front_door=True,
)
report = asyncio.run(doctor.check("http://127.0.0.1:3000"))
print(report.to_dict()["assessments"])
raise SystemExit(report.exit_code)
```

In an async application, use `await doctor.check(url)`. For a local process, use `await Doctor().check_stdio(["./server"])`.

### C# and .NET

```csharp
using AgentGate.Connect;

var doctor = new Doctor(expectTools: ["bakery__quote_cart"]);
var options = new SiteOptions(FrontDoor: true, DomainRoot: true, Disable: ["a2a", "ucp"]);
var report = await doctor.CheckAsync("http://127.0.0.1:3000", options);
Console.WriteLine(report.ToJson());
return report.ExitCode;
```

Use `await doctor.CheckStdioAsync(["./server"])` for a local process. Both entry points accept a `CancellationToken`.

### Go

```go
package main

import (
    "context"
    "encoding/json"
    "fmt"
    "os"

    "github.com/bdbrown4/agentgate/sdks/go/doctor"
)

func main() {
    report, err := doctor.Check(context.Background(), "http://127.0.0.1:3000", doctor.SiteOptions{
        Options: doctor.Options{ExpectTools: []string{"bakery__quote_cart"}},
        FrontDoor: true, DomainRoot: true, Disable: []string{"a2a", "ucp"},
    })
    if err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(2) }
    if err := json.NewEncoder(os.Stdout).Encode(report); err != nil { os.Exit(2) }
    os.Exit(report.ExitCode())
}
```

Use `doctor.CheckStdio(ctx, []string{"./server"}, doctor.StdioOptions{})` for a local process.

### Rust

```rust
use agentgate_connect::doctor::{Doctor, OptionsError, SiteOptions};

#[tokio::main]
async fn main() -> Result<(), OptionsError> {
    let doctor = Doctor {
        expect_tools: vec!["bakery__quote_cart".into()],
        ..Doctor::default()
    };
    let options = SiteOptions {
        front_door: true,
        domain_root: true,
        disable: vec!["a2a".into(), "ucp".into()],
        ..Default::default()
    };
    let report = doctor.check("http://127.0.0.1:3000", options).await?;
    println!("{}", report.assessments);
    std::process::exit(report.exit_code().into());
}
```

The example uses Tokio with `macros` and `rt-multi-thread` enabled. Use `doctor.check_stdio(&["./server".into()], Default::default()).await` for a local process.

## Options and boundaries

| Option | Behavior |
| --- | --- |
| `--json` | Emit report schema 1. The engine identifies itself as `python`, `dotnet`, `go` or `rust`. |
| `--expect-tools a,b` | Require exact names in the complete listing. This flag grants no execution permission. |
| `--timeout 5000` | Per-request milliseconds from 1 through 120000. The default is 5000. Website runs default to 30 seconds total. A stdio run allows the greater of 30 seconds and twice this timeout. |
| `--front-door` | Check the MCP link in initial HTML, GET and HEAD, Markdown negotiation, Vary, token counts and the UCP business profile when present. |
| `--storefront` | Inspect initial JSON-LD, offers, up to 25 distinct names in HTML and the linked Markdown alternate, checkout wording and declarative forms. It can be used on a static site without negotiated Markdown. |
| `--domain-root` | Compare the chosen endpoint with anonymously fetched catalog cards and the optional slash-path alias. Follow up to eight distinct linked cards. |
| `--registry namespace/name` | Check the exact latest active official listing against the selected URL. The lookup is anonymous. It never supplies a new target to the MCP client. |
| `--origin https://reader.example` | Compare anonymous public document reads with and without the Origin header. Supply an origin without a path. No preflight or browser is involved. |
| `--bearer-env NAME` | Read the bearer token from a local environment variable. Credentials require HTTPS. For local HTTP tests use `127.0.0.1` or `[::1]`. This rule also applies to library headers. |
| `--header "X-API-Key: value"` | Set one Authorization or X-API-Key value per header name on website checks. For bearer tokens prefer `--bearer-env` so secrets stay out of the process list. |
| `--allow-cross-origin` | Permit anonymous requests to public HTTPS origins selected by reviewed discovery metadata or redirects. This is an explicit network expansion. |
| `--disable a2a,ucp` | Omit unused surfaces. Supported names are `mcp`, `a2a`, `aiCatalog`, `guides`, `llmsTxt` and `ucp`. Disabling `mcp` conflicts with `--expect-tools` and `--registry`. |
| `--stdio`, `--legacy`, `--env NAME` | Select a local executable, optional legacy negotiation and extra environment variables. End options with `--`. |
| `--search-quality FILE` | [Offline search quality](search-quality.md) for one local capture. Only the optional `--json` flag may follow. |
| `--cases FILE` and `--allow-tools a,b` | Explicit local execution only. Neither flag works with URL checks. |

### Targets, redirects and credentials

Start with the HTTP(S) URL of a page you operate or have permission to test. Use a URL without embedded credentials, a query string or a fragment. The starting origin is trusted input and may be a local development server. Never mount the local CLI as a service that accepts arbitrary visitor-supplied URLs.

- By default Doctor follows up to three redirects per request within the original origin and skips an off-origin MCP handshake. A required list or Registry check cannot pass without a verified endpoint. A move from `shop.example` to `www.shop.example` changes the origin. Test the canonical URL first.
- With `--allow-cross-origin` the network client checks public HTTPS destinations and connects to an approved address. A redirect that leaves the starting origin drops caller credentials for the rest of that chain. To inspect a private inventory on another origin, start a separate run there with the appropriate account.
- A legacy MCP session ID must come from the selected endpoint's own origin. A redirect to another host, scheme or port cannot establish a session for that endpoint. Doctor also refuses to forward an existing session ID across origins. A stateless server may omit the header. If supplied, `Mcp-Session-Id` must appear once and contain 1–2048 printable ASCII characters without spaces.
- `--origin` checks public document response headers using anonymous requests. It does not enable cross-origin navigation. `--registry` performs an anonymous lookup against the official registry. It does not authorize a discovered server.
- Supply scoped credentials only to a trusted site. An ordinary authenticated check can send them to other paths on that origin. Use a pinned [baseline](#capture-and-compare-a-contract) to restrict authenticated contract collection. Do not include both `--bearer-env` and an Authorization header. Baseline commands use `--header-env` with one complete header.

### Website findings

Doctor checks the original HTTP response, alternate Markdown, visible text, catalog entries and cards. It can discover an endpoint through a catalog even if a link is missing from the home page. Check `checks[].discoverySource` to tell a conventional fallback from a link. A green handshake can coexist with poor text discovery.

On a storefront, `--front-door` reads the UCP business profile anonymously and rejects profile redirects. It checks revisions, capability and service bindings, schema authorities, payment handler declarations and signing-key metadata. The August 2026 capability declarations require schema URLs. The April revision allows omission. Unknown dated revisions produce a warning. An unadvertised missing profile is a skip. Doctor never follows UCP service or schema URLs, verifies a merchant’s eligibility or tries checkout. See [UCP shopping](native-ucp.md) for the distinct server implementation.

Use `--storefront` for the initial HTML, linked Markdown, product offers, checkout wording and declarative controls. A pass says what a lightweight client could read. It does not prove JavaScript executed, an image decoded or a browser registered the tool.

The text-only assessment looks for the complete address in visible text or a Markdown label. A longer URL such as `/mcp/server-card` and a link with the label “connect” are insufficient evidence that a reader will see the address. A Markdown alternate advertised by an HTTP `Link` header also counts for `--storefront`. Doctor fetches the alternate anonymously.

Supply `--allow-tools` as one comma-separated list. The same rule applies to `--expect-tools` and `--disable`. Empty values and repeated options stop the CLI before it launches a local process. You may repeat `--env` to pass multiple environment variables.

During a local inspection, Doctor can negotiate an older revision when the server reports a compatible legacy version. It answers a legacy `ping` and refuses unsupported requests such as `roots/list`. The [2026 protocol changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) removed `ping`. An unexpected server request during modern discovery or listing fails the inspection. These exchanges do not authorize tool calls.

### Reading the connection result

| What the server sends | Doctor's result |
| --- | --- |
| A tools capability and an empty `tools/list` | `ready` with zero tools. Any required names are missing. |
| Resources or prompts without a tools capability | `no-tools`. Doctor skips `tools/list`. A required name makes the check fail. |
| A successful discovery with invalid protocol versions | The handshake fails. Doctor stops before listing or running any cases. |
| A tool listing with an invalid schema, description or hint | `listing-failed`. The report keeps the individual checks so you can locate the invalid field. |
| HTTP 401 or 403 during discovery | Doctor records `unauthorized` or `forbidden` and stops. It does not retry the request as a legacy handshake. |
| An empty event or a keepalive with a different event type | Doctor waits for the matching JSON-RPC reply on the message stream. It closes the stream once the reply arrives. |

Native Doctor considers up to eight MCP cards from a linked catalog. A card that only describes a local package can appear before the remote server. When a card offers multiple remotes, Doctor prefers the one matching the advertised endpoint and checks its version list.

A tool card may use different wording. The comparison covers names, input and output schemas, and annotations. Reordering `required`, `enum` or a union's types preserves the contract. Reordering positional `prefixItems` or arrays inside `const` changes it.

By default reads are bounded to 512 KiB per HTTP response. The four native website APIs support up to 16 MiB per response, 0–10 redirects per request and up to 10 minutes for a complete check. The CLI uses the default response and redirect limits.

Stdio accepts at most 1 MiB per line, 8 MiB total and 2,048 messages. Listings stop at 20 pages or 4,096 tools. Duplicate names, repeated cursors, unsafe control characters and malformed replies fail inspection. Scripts and forms are never executed by website checks.

A local process has one request outstanding at a time. The response ID must match that request, including the JSON type. A well-formed notification can arrive between responses. Doctor ignores its contents. A notification with a result, an error, an empty method or a non-object `params` fails inspection even if a correct response follows. One late reply to a timed-out `server/discover` may arrive while Doctor tries `initialize`. A version rejection with a blank entry in `supported` fails negotiation.

## Capture and compare a contract

Collect the view available to one caller before a release. Choose a private directory, a stable profile name and the site's canonical URL. The CLI refuses to overwrite an existing candidate.

```sh
agentgate-doctor-py baseline capture https://shop.example/ --profile public --out candidate.json --json
```

Review that exact artifact. Put the approved copy in protected storage as `approved.json`. A different runtime can run the comparison on the same site.

```sh
agentgate-doctor-rs baseline compare https://shop.example/ --profile public --against approved.json --json
```

Require `status` equal to `"pass"` and exit `0`. Treat `review` and `blocked` as release decisions that require attention. Treat `inconclusive` as missing evidence. Never approve a capture by copying the just-generated file over the comparison target during the same run.

For a private view, set `SHOP_AUTH` through the job's secret manager to one complete header such as `Authorization: Bearer …`. Pin the same-origin endpoint when capturing and use the same profile, credentials and canonical URL when comparing. The approved file supplies the pin on comparison.

```sh
agentgate-doctor-dotnet baseline capture https://shop.example/ --profile inventory --endpoint https://shop.example/mcp --header-env SHOP_AUTH --out staff-candidate.json --json
agentgate-doctor-go baseline compare https://shop.example/ --profile inventory --header-env SHOP_AUTH --against staff-approved.json --json
```

Use a regular local file up to 4 MiB. Keep candidates private even though the file records contract fingerprints instead of raw schema bodies and credentials. Set explicit directory permissions on Windows. A baseline describes what one profile can see. A separate [governance report](release-review.md#compare-private-access-and-approvals) covers registration and approval policy.

## Use the result in CI

Exit `0` means the inspection completed without failures. Warnings and skips can still appear. Exit `1` means a check failed. Exit `2` means invalid options or an incomplete run. An option error can occur before there is a report.

With `--json`, collect stdout and stderr separately. Parse the report even when the status is nonzero. If stdout is empty, read stderr for a usage error. Check `toolCalls` before retrying any interrupted local case. A server may have completed work without returning the reply.

Read `schemaVersion` and `engine` before parsing. Key automation on `checks[].id`, `checks[].status`, `assessments`, `tools.listed` and `toolCalls`. The report omits raw credentials, child stderr, session IDs, process arguments and tool payloads. Treat tool names in an authenticated inventory as private. A zero-call report verifies discovery and metadata only.

## How this compares with the TypeScript Doctor

The five engines have separate code for HTTP, stdio, discovery, assessment, formatting and release comparisons. The gateway can be in a different process, a different language or an unrelated MCP project. No Doctor delegates a check to the hosted form.

| Evidence | What the tests compare |
| --- | --- |
| [Website and stdio matrix](../connect/doctor-matrix.py) | Exit codes, check IDs and severities, discovery source, protocol outcome, the three website assessments and counts of explicitly authorized local calls. Includes invalid later cases that must suppress the entire batch. |
| [Advanced fixtures](../connect/doctor-advanced.py) | Catalog media types, redirects, anonymous off-origin boundaries, invalid MCP session headers, UCP profile rules and portable baseline fingerprints. |
| [Public gateway matrix](../connect/gateway-matrix.py) | All five Doctors against all five gateways for public, scoped and disabled views. |
| [Two-process bakery](../connect/conformance.mjs) | Clients, access policy, WebMCP and private service combinations. |
| [Windows launch fixture](../connect/doctor-windows.py) | A controlled local replacement for npm verifies literal arguments and the child environment. No installation occurs. |

The test suite deliberately omits Node from the native executable path for normal inspection runs. Engine identifiers, host exceptions, timing, platform-specific exit details and wording can differ. Prefer stable fields and pin the versions you test. A passing matrix demonstrates the covered scenarios and leaves application-specific behavior for your own tests. Use the [SDK reference](language-reference.md) to find each library's report formatter and baseline methods.
