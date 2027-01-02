# SDK engineering review

This review starts at commit `b175a44e` (TypeScript 4.4.0 and Connect 1.4.0).
It covers five independent gateways and Doctor implementations. See the
[change log](../../CHANGELOG.md) for user-visible changes and the
[conventions](CONVENTIONS.md) for future contributions.

## What mattered most

1. **Payment and approval state.** A cancellation during a store operation
   could leave a spend reservation behind or let the next step run. The
   most important test pauses a payment while saving the hold, cancels the
   journal entry, then lets the write finish. Check the journal, budget and
   provider call count together. A cancelled attempt must stay cancelled,
   hold no funds and send no payment. Once a provider may have acted, the
   safe outcome changes. Keep uncertain attempts for reconciliation.
   A clock-controlled [checkout test](../../connect/acp-conformance.py)
   also found that Go, Rust and .NET accepted a new payment at the exact
   expiration instant. All five now use an exclusive deadline. The test
   covers both sides of that instant, an existing order and a lost receipt.
   It also distinguishes a worker stopping before the first journal entry
   from a cancellation while the provider may still be acting. The first
   must expire. The second must keep the attempt key for reconciliation.
   A [Python regression](../../sdks/python/tests/test_checkout.py) also
   checks a failed journal read. Recovery waits until the store can
   distinguish these two cases.
2. **Caller isolation and protocol errors.** A handler can be correct while
   the adapter leaks a mutable notice between requests, drops the request
   ID or invokes a prompt on malformed input. The
   [gateway cases](../../connect/gateway-conformance.py) compare hidden
   and unknown tools across caller changes. The
   [tool cases](../../connect/tool-conformance.py) exercise malformed
   metadata and structured errors. These checks use the actual wire replies.
3. **Maintainability.** Large route bodies obscured ownership of sessions,
   timers and writes. Separate the protocol decisions from request I/O,
   keep the final authority check close to the effect and let the host
   application decide business rules. Each SDK uses the language's own
   concurrency and error model.
4. **Contributor experience.** An example that compiles can still promise
   the wrong behavior. The tutorials verify that approval requires a retry,
   a different revision cannot use the grant and a denied charge never
   reaches the provider. The original grant remains valid for its exact
   arguments. The host must check the current revision before sending.

## Findings by SDK

The following excerpts show the relevant lines before and after the change.
They omit surrounding guards and unrelated branches. They are implementation
notes, separate from the [runnable examples](../../site/README.md#verify-the-examples).

### TypeScript

HTTP negotiation, session ownership, progress streaming, listings and tool
execution shared a closure with eight positional dispatch parameters. The
[HTTP adapter](../../sdks/typescript/src/surfaces/mcp-http.ts) now constructs
one typed message. The [tool runner](../../sdks/typescript/src/surfaces/mcp-tools.ts)
owns its deadline and cancellation. An omitted progress callback no longer
requires a placeholder between unrelated arguments.

```ts
// Before
return reply(await dispatch(body, auth.principal, req, undefined,
  sessionHeader ?? undefined, undefined, modern, clientCapabilities));

// After
const message: McpMessage = { body, principal, request, sessionId, modern, clientCapabilities };
// After negotiation and the batch and progress branches
return reply(await dispatch(message), streamReply);
```

Doctor shares handshake and pagination checks across HTTP and stdio. Keep
endpoint evidence separate from permission to connect. The federation
adapter now checks task shape before saving a binding. The payment adapter
[checks provider evidence](../../sdks/typescript/src/payments/evidence.ts)
even when a JavaScript caller bypasses TypeScript's declared result union.
An unrecognized success cannot be recorded as a capture.

### Python

The [SQLite store](../../sdks/python/src/agentgate_connect/state.py) checked
a shared worker, awaited a close and then accessed the worker again. Two
callers could race. The single worker now drains previously accepted work
and all callers await one shielded future. A cancelled waiter can leave
without cancelling shutdown for everyone else.

```py
# Before
if self._worker is not None:
    await asyncio.get_running_loop().run_in_executor(self._worker, close_db)
    self._worker.shutdown(wait=False)
    self._worker = None

# After
with self._submission:
    if self._closing is None:
        self._closing = self._worker.submit(self._db.close)
        self._worker.shutdown(wait=False)
    closing = self._closing
await asyncio.shield(asyncio.wrap_future(closing))
```

The ASGI handler gives each invocation its own cancellation state. Doctor
separates HTML parsing from endpoint selection and network work. Typed
journal records make the transition checks visible. The
[payment tests](../../sdks/python/tests/test_payment_recovery.py) cover
replacement of the approval policy during a wait and recovery after a
failed write. Static checks cover code inside unannotated functions too.

### .NET

The [payment engine](../../sdks/dotnet/AgentGate.Connect/Payments/PaymentsEngine.cs)
used exception text to decide whether cleanup could safely proceed. A
storage error with that text could disappear. Only a known inactive hold
now yields a missing result. Storage failures propagate. Public callers of
`ReconcileAsync` keep the original exception contract.

```csharp
// Before
if (Budget == null) return;
try { await Budget.ReleaseAsync(Hold(row)); }
catch (InvalidOperationException ex) when (ex.Message == "Reservation is missing or already closed") { }

// After
if (Budget != null)
    await Budget.TryReconcileAsync(Hold(row), "released", CancellationToken.None);
```

Cleanup here must finish even if the client disconnects. Normal request
work still observes the caller's token. The
[progress writer](../../sdks/dotnet/AgentGate.Connect/AgentGateway.Mcp.Progress.cs)
stops accepting new writes and waits for queued writes before the final
response. The MCP partial class groups routing, dispatch and tool policy
in separate files. Doctor owns discovery evidence for one run.

### Go

A callback could reuse the same approval map across requests. The
[wire adapter](../../sdks/go/gateway/mcp_dispatch.go) now owns the two
maps it changes. It can add modern response fields without affecting a
later legacy response. Nested payloads that are only read stay shared.

```go
// Before, a successful call passed the returned maps straight through.
result.notice, err = m.g.opts.Approvals.Authorize(c, clone(e.info), result.args, params, modern)

// After, in the successful non-nil branch
result.notice = maps.Clone(result.notice)
if meta := obj(result.notice["_meta"]); meta != nil {
    result.notice["_meta"] = maps.Clone(meta)
}
```

Validation keeps the work budget on a per-call visitor shared by child
schemas. Doctor separates destination planning from requests. The
[payment attempt](../../sdks/go/payments/payment_attempt.go) checks
`ctx.Err()` after the final store read, including when a store returns
success after cancellation. Cleanup gets its own bounded context.

### Rust

Indexing into a scalar `_meta` could panic while encoding a tool error.
The [tool adapter](../../sdks/rust/src/gateway/mcp/tool.rs) preserves
existing object fields, replaces a malformed container, and returns a
typed reply that the dispatcher pairs with the request ID.

```rust
// Before
value["_meta"]["io.github.bdbrown4.agentgate/errorData"] = data;

// After
if !value["_meta"].is_object() {
    value["_meta"] = json!({});
}
value["_meta"]["io.github.bdbrown4.agentgate/errorData"] = details;
```

The [shared checkout cases](../../connect/acp-conformance.py) found a
second difference. When a request supplied an incomplete instrument and a
legacy token, Rust silently used the token and completed the sandbox
order. The legacy token is now selected only when the instrument is absent.
All five SDKs reject an incomplete instrument before dispatch. The tests
still exercise the supported legacy form.

The active-call guard removes registrations when a future exits. The
[payment claim](../../sdks/rust/src/payments/engine/claim.rs) tracks which
resources an interrupted attempt still owns. Its recovery state distinguishes
a known pre-dispatch interruption from a possible provider effect. Explicit
cleanup and task cancellation exercise the same ownership rules. A process
crash still requires [durable recovery](../transactions.md).

## Documentation coverage

The audit followed an installation through a first request, a permission
failure, diagnosis and recovery. The [documentation index](../README.md)
links each task to the language and workflow guides.

- The [Pages checks](../../site/README.md#verify-the-examples) cover package
  versions, guide navigation, HTML and Markdown, search, `llms.txt`, and
  repository paths and headings in 106 Markdown files. They check local
  destinations and project links. They do not test third-party uptime.
- The regular suite type-checked 82 TypeScript and TSX examples, including
  nine that rely on a framework, a parser or a particular file layout.
  Temporary edits to an Express call, a YAML import, a JSX attribute and
  relative paths produced diagnostics naming the affected Markdown blocks.
  Both Express examples also served a tool list locally. The React forms
  rendered with and without WebMCP attributes.
- The regular suite checks syntax alone for the remaining two excerpts.
  Both matched the bakery's source and compiled against its actual helpers
  in memory during this review. Repeating those two type checks requires
  access to the bakery application.
- The [package checks](../../connect/doc-snippets.py) exercise published
  usage patterns with local builds. They caught a stale .NET assembly
  and two incorrect Rust error paths. The [comparison tables](../language-reference.md)
  now resolve names using the Python package, C# compiler, Go documentation
  and rustdoc. For TypeScript the index covers all 22 entry points and
  154 distinct runtime exports. A name check alone cannot establish that
  similarly named functions behave alike.
- The guides now distinguish public connection cards from caller-specific
  tool cards, show mounted paths, and explain when a CLI example can run
  application code. CLI commands use the scoped npm name in source and on
  Pages. Historical release guides retain their original wording.

## Verification

The table compares the baseline with the 4.4.1 and 1.4.1 candidates
after independent review, using local fixtures on Windows x64.
Each runner counts different units. Read the rows separately. See [local commands](../../CONTRIBUTING.md#check-a-change-locally)
and the [cross-language workflow](../../.github/workflows/connect.yml).
The workflow runs the [conformance suites](../../connect/README.md) on
pull requests and pushes to `main`. The API comparisons and latency samples
below describe this review only.

| SDK | Before | After | Other checks that passed |
| --- | ---: | ---: | --- |
| TypeScript 5.9.3, Node 22.23.4 | 1,314 | 1,334 | Six extension tests as well, strict type and unused checks, build, npm tarball, Express and Next.js consumers |
| Python 3.12.14 | 236 | 254 | Ruff format and lint, mypy for Linux and Windows, wheel install, source distribution, Twine and dependency checks |
| .NET SDK 10.0.405 | 17 groups | 17 groups | Additional cases within groups, library formatting and analyzers, six Release builds with warnings as errors, NuGet consumers and Doctor tool |
| Go 1.27.5 | 170 | 184 | Includes subtests. Same result under the race detector, clean gofmt, vet, module checks, build and package installation |
| Rust 1.97.0 | 127 | 137 | All features. Packaged default tests rose from 124 to 134. rustfmt, Clippy with warnings denied, build and package checks passed |
| Documentation | 46 | 52 | Local site build, browser checks at five widths, interactive catalog and both MCP client generations |

### Independent review and follow-up

The second pass traced requests through cancellation, storage failures and
restarts. These examples illustrate why a successful response alone is an
incomplete test.

- **MCP streams.** The TypeScript gateway now releases a session slot
  when Fetch signals a disconnect, including when the consumer never
  cancels the response body. The [.NET checks](../../sdks/dotnet/Checks)
  require outstanding progress frames to finish before the final reply.
- **Federation.** The Python [deadline tests](../../sdks/python/tests/test_federation_timing.py)
  distinguish a discovery timer firing early from caller cancellation.
  The transport uses the timeout owner's signal instead of sampling a
  second clock to decide why discovery stopped.
- **Checkout.** The [payment fixtures](../../connect/payments-conformance.py)
  exercise 176 dispatch and surface checks per SDK. They also interrupt
  a budget write, retry a cancelled operation and keep unresolved evidence
  available for reconciliation. A processor can report a smaller capture
  than the basket total. The receipt keeps that amount and
  [ACP](../../connect/acp-conformance.py) withholds the order.
- **Single-use consent.** [AP2 fixtures](../../connect/ap2-conformance.py)
  exercise release, reuse and a legacy marker with a one-minute expiry.
  An old expiry must never attach to a new claim. Follow the
  [payment rollout steps](../migration.md#typescript-441-and-connect-141)
  when upgrading a shared store.

### Compatibility evidence

- Compared declarations and exports across all npm entry points. All 414
  type and value names counted by entry point remained available. Changes
  include narrower internal helper inputs, private members and a symbol
  used between the budget and payment engine. The symbol is outside the
  public package exports.
  The .NET assembly comparison covered 165 exported types, including
  parameter defaults and nullability. The Go comparison covered eight
  packages including method sets and field tags. All 272 public rustdoc
  item pages retained their signatures. Version values changed in the .NET gateway
  defaults and in the Go and Rust constants.
- Comparing the Python wheels caught a constructor annotation that
  excluded partial plugin hosts. The [typed callers](../../sdks/python/tests/test_public_api.py)
  run under pytest and mypy. Across 644 inspected Python entries, the
  cleanup methods `SQLiteStore.close` and `AgentGateway.aclose` now have
  explicit `None` return annotations.
- Compared 120 MCP replies from the two builds, including both protocol
  families, tool visibility, compact quotes, errors, prompts and resources.
  The JSON and selected headers matched after normalizing ephemeral
  origins and object-key order. The intentional corrections above have
  separate tests. These samples are not an exhaustive equivalence proof.
- Each standalone gateway passed 1,086 assertions over 204 requests, up
  from 819 over 160. All 25 gateway and service pairings agreed on the
  $20 quote and scoped stock access. Doctor matched 155 shared scenarios
  across five engines. The two-process fixture intentionally disables
  optional surfaces and reports one skipped check. Standalone tests include
  MCP clients 1.x and 2.x, A2A 0.3 and 1.0, and WebMCP with three provider
  fixtures and Chrome 159's experimental API.
- Each SDK passed 30 read-only contract cases, 19 transaction cases and
  104 checkout lifecycle requests. On each of SQLite, PostgreSQL 17.12 and
  Redis 8.12.2 the journal suite exercised five races and 25 ordered
  recovery handoffs. Ten further mixed-SDK HTTP and MCP races produced a
  single simulated capture per purchase.

### Checks on the published packages

The [release commit](https://github.com/bdbrown4/agentgate/commit/736c59f98f98ead61f38e3a50c2320dd93c07df6)
passed the [Linux and Docker checks](https://github.com/bdbrown4/agentgate/actions/runs/53247302408).
After publication, fresh Windows consumers installed TypeScript 4.4.1
from npm and Connect 1.4.1 from PyPI, NuGet, Go modules and crates.io.
The .NET library and Doctor ship separately. Both NuGet packages passed
signature verification.

- Each installed gateway passed the 1,086 wire assertions above.
  The [Doctor matrix](../../connect/gateway-matrix.py) paired each of
  the five CLIs with every gateway. All 25 pairs agreed on public
  discovery, scoped tool visibility and deliberately disabled MCP.
  Each CLI also passed the [48 search checks](../../connect/doctor-search.py).
- The [read-only contracts](../../connect/contract-conformance.py) and
  [transaction cases](../../connect/transaction-conformance.py) passed
  against the installed SDKs. The recovery fixtures used disposable
  SQLite, PostgreSQL and Redis stores with simulated providers.
- The same 120 MCP samples matched the baseline after publication.
  These samples check wire compatibility. The separate fault tests
  exercise the corrected cancellation and recovery behavior.

### Performance check

The timing rerun compared saved builds from the baseline commit with
the published packages on the same Windows machine. It used the example
gateway builds, including a Rust debug build. Compare versions within a
row. Build settings and runtimes differ across rows.

The [local bakery fixture](../../connect/gateway-conformance.py) ran
anonymous MCP `tools/list` and a `tools/call` quote for two sliced loaves.
Each round warmed both revisions with 40 requests per operation, then
alternated them over 12 blocks of 30 requests. The table gives medians
of 36 block means across three rounds, in milliseconds per request.

| SDK | List baseline | List published | Quote baseline | Quote published |
| --- | ---: | ---: | ---: | ---: |
| TypeScript | 14.71 | 14.57 | 14.54 | 14.47 |
| Python | 14.91 | 15.01 | 15.00 | 15.47 |
| .NET | 13.50 | 13.43 | 13.63 | 13.40 |
| Go | 13.88 | 13.23 | 13.64 | 13.88 |
| Rust | 14.91 | 14.96 | 14.60 | 15.00 |

Each call opened a new loopback connection. The largest increase in
median time was 0.47 ms for the Python quote. The interquartile ranges
overlapped in all ten comparisons. The timings
include client and Windows network overhead. They cannot predict production
throughput or tail latency. For the isolated
[Go validator](../../sdks/go/gateway/schema_validation_test.go), allocations
per 32-line basket fell from 435 to 403. Repeat from `sdks/go` with
`go test ./gateway -run '^$' -bench BenchmarkValidateBasket -benchmem -benchtime=550ms -count=6`.

## Limits and follow-up

- Windows and Linux were exercised. macOS remains untested. The Linux
  mypy target checks types only. The Linux runtime and Docker results
  come from CI. No test placed a production order or charged a customer.
- Broader checks outside the repository configuration still report work.
  The ESLint recommended rules reported 27 findings, down from 92.
  Fourteen flag deliberate control-character checks, six flag fields
  omitted by destructuring, and seven concern explicit `any`. A trial
  Prettier profile (single quotes, width 110) would change 104 files,
  down from 110. A separate `ruff check --isolated src` reported 128
  findings, down from 531, including broad exception handling. Review
  those boundaries individually before changing error or cleanup behavior.
- The TypeScript MPP route setup, Python gateway constructor, Go HTTP
  router, and .NET and Rust schema visitors still combine several
  decisions. Further splits should start from a concrete change and a
  test for the affected behavior.
