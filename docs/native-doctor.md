# Native Doctor

A site can advertise the right endpoint to a program, hide that address from someone reading plain text, and still accept a valid MCP connection. Doctor reports those three observations separately. Each AgentGate Connect SDK includes its own inspection engine. Run it on a local machine or in CI with **no Node, npm, Docker or hosted checker**.

These engines are versioned with [AgentGate Connect](connect.md) **0.1.0 preview**. They work against sites and local MCP servers built with other SDKs. You can use Doctor without installing an AgentGate gateway.

## Pick a language

The following commands use a checkout of [the repository](https://github.com/bdbrown4/agentgate). Source builds work before the registry packages are published. Start in the indicated directory. Replace `https://shop.example` with a site you operate.

| Directory | Run from source | Command once installed |
| --- | --- | --- |
| [Python](../sdks/python/README.md) | `python -m pip install .` then `python -m agentgate_connect https://shop.example` | `agentgate-doctor-py` |
| [.NET](../sdks/dotnet/README.md) | `dotnet run --project DoctorCli -- https://shop.example` | `agentgate-doctor-dotnet` |
| [Go](../sdks/go/README.md) | `go run ./cmd/agentgate-doctor-go https://shop.example` | `agentgate-doctor-go` |
| [Rust](../sdks/rust/README.md) | `cargo run --locked --bin agentgate-doctor-rs -- https://shop.example` | `agentgate-doctor-rs` |

Python uses `agentgate-connect` on PyPI. The .NET library is `AgentGate.Connect`, and the companion .NET tool is `AgentGate.Connect.Doctor`. The Go module is `github.com/bdbrown4/agentgate/sdks/go`. Rust’s crate name is `agentgate-connect`. These are separate builds and release approvals. The TypeScript SDK keeps the npm name `@bdbrown4/agentgate`.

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

### Inspect an executable

```sh
agentgate-doctor-rs --stdio --expect-tools lookup --json -- ./my-mcp-server
```

Everything after `--` is a trusted executable and literal arguments. Running an executable can install software, open a browser or change files before answering a single message. Review it first. The engines launch the program directly and keep a small environment for the operating system, home, path, locale and temporary files. Use `--env NAME` for an additional variable. A child still has the operating system permissions of the launching account. This is not a sandbox.

By default the local client tries `server/discover` for `2026-07-28`, then falls back to `initialize` on a supported legacy refusal or discovery timeout. Use `--legacy` to start directly with `initialize`. The engines recognize `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. They send `notifications/initialized` after a legacy handshake. They then list tools, check schema shapes, review annotations and look for compact response guidance.

A tool without hints uses the protocol defaults. A contradictory pair such as read-only and destructive prompts a warning. These hints never authorize a call.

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
2. The list supplied to `--allow-tools` must equal the set of tool names in the file. Wildcards, repeated allowlist names, duplicate JSON keys and missing expectations fail before launch. Each Doctor flag can appear once, except `--env`.
3. Doctor validates **all** cases against the listed tools before sending the first call. A missing tool, rejected argument or unsupported constraint stops the batch.
4. Cases run in order. `textIncludes` tests a literal substring in a text block. `structuredContent` requires an exact, nonempty object. Supplying both requires both to match. Doctor checks every content block, including images, audio, resources and resource links. A malformed block, error or mismatch stops further calls. Doctor never retries a tool call. Check `toolCalls` before running the batch again after a timeout.

Use one regular UTF-8 JSON file no larger than 64 KiB with 1–20 cases. Functional checks accept a conservative subset of JSON Schema. This includes primitive types, objects, properties, required fields, additional properties, homogeneous arrays, numeric bounds, length limits, `enum` and `const`. Use the [Node CLI guide](doctor.md#run-functional-cases-over-stdio) for its own validation rules. The native engines refuse unsupported constraints on evaluated values, including references, regexes, formats and combinators. A schema can be inspectable and still be unsuitable for functional execution.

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
| `--timeout 5000` | Per-request milliseconds, 1 through 120000. The overall inspection budget is at least 30 seconds or twice the per-request setting, whichever is greater. |
| `--front-door` | Check the MCP link in initial HTML, GET and HEAD, Markdown negotiation, Vary, token counts and basic UCP profile shape. |
| `--storefront` | Inspect initial JSON-LD, offers, up to 25 distinct names in HTML and the linked Markdown alternate, checkout wording and declarative forms. It can be used on a static site without negotiated Markdown. |
| `--domain-root` | Compare the chosen endpoint with anonymously fetched catalog cards and the optional slash-path alias. Follow up to eight distinct linked cards. |
| `--registry namespace/name` | Check the exact latest active official listing against the selected URL. The lookup is anonymous. It never supplies a new target to the MCP client. |
| `--origin https://reader.example` | Compare anonymous public document reads with and without the Origin header. Supply an origin without a path. No preflight or browser is involved. |
| `--bearer-env NAME` | Read the bearer token from a local environment variable. Credentials require HTTPS. For local HTTP tests use `127.0.0.1` or `[::1]`. This rule also applies to library headers. |
| `--disable a2a,ucp` | Omit unused surfaces. Supported names are `mcp`, `a2a`, `aiCatalog`, `guides`, `llmsTxt` and `ucp`. |
| `--stdio`, `--legacy`, `--env NAME` | Select a local executable, optional legacy negotiation and extra environment variables. End options with `--`. |
| `--cases FILE` and `--allow-tools a,b` | Explicit local execution only. Neither flag works with URL checks. |

The native engines accept an operator-selected HTTP(S) URL without embedded credentials, query or fragment. Only run against targets you trust. They reject redirects, avoid environment proxies and stay on the starting origin. An off-origin MCP address skips the handshake. An explicit `--expect-tools` or `--registry` check then fails because the endpoint cannot be verified. The explicit registry lookup for a same-origin endpoint is the only request to a separate fixed origin. Do not expose a local Doctor command as a public service accepting arbitrary targets.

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
| An empty event followed by the matching JSON-RPC reply | Doctor skips the empty event and closes the stream once the reply arrives. |

Native Doctor considers up to eight MCP cards from a linked catalog. A card that only describes a local package can appear before the remote server. When a card offers multiple remotes, Doctor prefers the one matching the advertised endpoint and checks its version list.

A tool card may use different wording. The comparison covers names, input and output schemas, and annotations. Reordering `required`, `enum` or a union's types preserves the contract. Reordering positional `prefixItems` or arrays inside `const` changes it.

Reads are bounded to 512 KiB per HTTP response. Stdio uses newline-delimited JSON-RPC, at most 1 MiB per frame, 8 MiB total and 2,048 messages. Listings stop at 20 pages or 4,096 tools. Duplicate names, repeated cursors and malformed replies fail inspection. Scripts and forms are never executed by website checks.

## Use the result in CI

Exit `0` means the inspection completed without failures. Warnings and skips can still appear. Exit `1` means a check failed. Exit `2` means invalid options or an incomplete run. An option error can occur before there is a report.

Read `schemaVersion` and `engine` before parsing. Key automation on `checks[].id`, `checks[].status`, `assessments`, `tools.listed` and `toolCalls`. The report omits raw credentials, child stderr, session IDs, process arguments and tool payloads. Treat tool names in an authenticated inventory as private. A zero-call report verifies discovery and metadata only.

## How this compares with the TypeScript Doctor

The [conformance suite](../connect/doctor-conformance.py) runs each native engine against local HTTP and stdio fixtures with Node off the executable path. A separate run exercises the installed npm CLI against the same peers. The [bakery suite](../connect/conformance.mjs) also checks every native engine with public and scoped callers against five different services.

Use the [TypeScript Doctor](doctor.md) for the full protocol-specific UCP profile validator, comprehensive catalog media checks, optional public cross-origin probing, detailed remediation and [release baselines](release-review.md). Native Doctor checks UCP revision syntax, services and handler containers only. Raw report fields, check counts, HTML heuristics and error wording can vary. Pin the engine version and the required check IDs for a release decision.
