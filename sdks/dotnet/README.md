# AgentGate Connect for .NET

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway directly in ASP.NET Core on .NET 10. `AgentGate.Connect` includes an independent C# Doctor and an optional private listener built on the MCP C# SDK. The `AgentGate.Connect.Doctor` tool runs the same Doctor from the command line. Both packages work without Node.

Use `AgentGate.Connect.Testing.ReadOnlyContract.RunAsync` to [check one read-only operation](https://bdbrown4.github.io/agentgate/docs/contract-testing/) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `AgentGate.Connect.TransactionJournal` to [share one approved purchase across routes](https://bdbrown4.github.io/agentgate/docs/transactions/). In a disposable fixture, `AgentGate.Connect.Testing.TransactionContract.RunAsync` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

Use `Doctor.AssessSearchQuality` or `agentgate-doctor-dotnet --search-quality menu.json --json` to [check search quality](https://bdbrown4.github.io/agentgate/docs/search-quality/). Score recorded results offline, including missing IDs, unexpected matches, duplicate hits and first-match rank. Only reviewed local stdio cases can execute a search tool.

## Choose a package

| Goal | NuGet ID | Version |
| --- | --- | --- |
| Host a gateway or call Doctor from C# | [`AgentGate.Connect`](https://www.nuget.org/packages/AgentGate.Connect/1.4.1) | `1.4.1` |
| Run Doctor from a shell or CI | [`AgentGate.Connect.Doctor`](https://www.nuget.org/packages/AgentGate.Connect.Doctor/1.4.1) | `1.4.1` |

From an ASP.NET Core project targeting `net10.0`, add the library from NuGet.

```sh
dotnet add package AgentGate.Connect --version 1.4.1
```

You can also use a project reference to `sdks/dotnet/AgentGate.Connect/AgentGate.Connect.csproj` in a source checkout. The [SDK comparison](https://bdbrown4.github.io/agentgate/docs/language-reference/) maps the TypeScript APIs to their .NET counterparts. Review the [shared deployment checklist](#safely-upgrading-shared-deployments) before changing the workers that access existing records.

## Serve a public gateway

This `Program.cs` registers one public, read-only tool. Run it with `dotnet run --no-launch-profile`. The gateway exposes the tool at `http://127.0.0.1:8000/mcp` and publishes its discovery documents on that origin.

```csharp
using AgentGate.Connect;
using System.Text.Json.Nodes;

const string url = "http://127.0.0.1:8000";
var app = WebApplication.CreateBuilder(args).Build();
var gateway = new AgentGateway(new GatewayOptions("Bakery", url));
gateway.Tool(new GatewayTool(
    "pickup_hours", "Get the bakery's pickup hours.",
    new JsonObject { ["type"] = "object", ["additionalProperties"] = false },
    (_, _) => ValueTask.FromResult(new JsonObject
    {
        ["content"] = new JsonArray(new JsonObject
            { ["type"] = "text", ["text"] = "Friday, 3:30 to 6:30 p.m. Eastern" })
    }),
    Public: true, Annotations: new JsonObject { ["readOnlyHint"] = true }));
gateway.Map(app);
await app.RunAsync(url);
```

Give every tool a public policy or explicit scopes. A read-only hint describes behavior to clients. The access policy determines who may invoke it. Configure an identity provider before registering scoped tools. See the [C# walkthrough](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) for input validation and cancellation.

### Try the complete shop

Stop the first example before reusing port 8000.

Try the [complete bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/PublicBakery/Program.cs) on loopback. The example has one public tool, `quote_cart`, and one private inventory tool, `stock`. Two sliced loaves cost $20. The quote uses fixed data and takes no payment.

From the root of an [AgentGate checkout](https://github.com/bdbrown4/agentgate) run these steps in a POSIX shell with OpenSSL. Use the .NET 10 SDK with the ASP.NET Core runtime. Use a fresh reader key for the example.

```sh
dotnet build sdks/dotnet/PublicBakery
export PORT=8000
export AGENTGATE_PREVIEW_TOKEN="$(openssl rand -hex 32)"
dotnet run --project sdks/dotnet/PublicBakery --no-launch-profile
```

In another terminal at the repository root, inspect the gateway and then call the local quote yourself.

```sh
dotnet run --project sdks/dotnet/DoctorCli -- doctor http://127.0.0.1:8000 --front-door --domain-root --expect-tools quote_cart --json
curl -sS http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_cart","arguments":{"quantity":2,"sliced":true}}}'
```

Look for `toolCalls` equal to `0` in Doctor and `result.structuredContent.totalCents` equal to `2000` in the curl response. Add `--bearer-env AGENTGATE_PREVIEW_TOKEN` in a shell with the same key to include `stock` in the inspection. Stop the application with Ctrl+C and clear the temporary variables. The [five-language guide](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote) includes PowerShell setup.

## Native Doctor

`AgentGate.Connect` includes the C# inspection API. The companion `AgentGate.Connect.Doctor` .NET tool exposes the same code as `agentgate-doctor-dotnet`. Follow the [tool installation guide](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/DoctorCli/README.md) or run `dotnet run --project sdks/dotnet/DoctorCli -- https://shop.example --front-door` from the repository root with a site you operate. To inspect the complete shop from C#, use the following code in a separate process.

```csharp
using AgentGate.Connect;

var doctor = new Doctor(expectTools: ["quote_cart"]);
var result = await doctor.CheckAsync("http://127.0.0.1:8000", new SiteOptions(DomainRoot: true));
Console.WriteLine(result.ToJson());
return result.ExitCode;
```

`CheckStdioAsync(["./server"])` starts a trusted executable directly and lists tools without invoking them. Neither entry point needs Node or the gateway. The [native Doctor guide](https://bdbrown4.github.io/agentgate/docs/native-doctor/) covers explicit functional cases and limits.

Start HTTP checks at a fixed site URL without credentials, a query or a fragment. Doctor resolves links relative to each document's final address. A discovered link can carry a query. Fragments stay local. The inspector prefers same-origin declarations and catalog cards over unrelated links. It reads the first 64 catalog entries and warns when entries remain. It stops and reports an incomplete check when markup exceeds the parser's complexity budget. Preserve that distinction when you use the exit code in CI.

For older servers, an older-only version offer or a declined discovery request can lead to `initialize`. An HTTP 401 or 403 ends the attempt. A server that issues an `Mcp-Session-Id` must return exactly one value on the selected MCP origin. Doctor refuses a session from another scheme, hostname or port, including after a redirect with cross-origin discovery enabled. A successful listing proves that this caller can read the available catalog.

To check tool behavior on a local server, review the case file and supply only the tool names you intend to run. Doctor validates the UTF-8 plan before launch. The Windows launcher uses a job object to close descendants along with the server.

The executable `agentgate-doctor-dotnet` also supports `init`, `check`, `simulate` and `serve` for [portable JSON projects](https://bdbrown4.github.io/agentgate/docs/native-cli/), `connect` for separate services and `baseline` for comparing the contract a caller can see. Use `--help` for the full list. The [release review guide](https://bdbrown4.github.io/agentgate/docs/release-review/) explains why policy reports and baselines stay private.

## Optional private MCP service

Choose `ConnectServer` if the handlers need their own service boundary. It uses a service credential. For direct access to the public caller, use `AgentGateway`.

```csharp
using AgentGate.Connect;

var service = new ConnectServer("bakery", "AGENTGATE_BAKERY_TOKEN")
    .Tool("price", "Quote a price in cents.", Access.Public(readOnly: true),
        (int quantity) => quantity is >= 1 and <= 12
            ? new { totalCents = quantity * 1000 }
            : throw new ArgumentOutOfRangeException(nameof(quantity)));
var builder = WebApplication.CreateBuilder();
service.AddTo(builder.Services);
var app = builder.Build();
service.Map(app);
await app.RunAsync("http://127.0.0.1:8001");
```

From [sdks/dotnet](https://github.com/bdbrown4/agentgate/tree/main/sdks/dotnet), use `dotnet run --project Bakery -- --source 8001` to generate the source for review. Set a fresh random service token in the environment and run `dotnet run --project Bakery -- 8001`. The example uses a project reference.

Each tool needs `Access.Public()` or `Access.Scoped(["inventory:read"])`. Register all tools before `Source` or `AddTo`. Use one dedicated application per service. The private token permits every tool. Keep it separate from gateway client keys. Replace the reviewed source and restart the gateway when policy changes.

Pass `rejectUnknownArguments: true` to `Tool` for a fixed set of named parameters. This sets `additionalProperties: false` on the input schema and uses the .NET serializer's `UnmappedMemberHandling.Disallow` setting for that tool. The default preserves the MCP SDK's argument handling.

See [Connect configuration](https://bdbrown4.github.io/agentgate/docs/connect/) for the gateway and client keys. For the [full private bakery](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/Bakery/Program.cs) the gateway namespace changes `quote_cart` to `bakery__quote_cart`. Keep separate credentials for callers and backend services.

## Safely upgrading shared deployments

**Stop all workers sharing an operation journal or payment store before switching versions.** This includes TypeScript 3.12.2 and older preview workers in any language. Earlier releases use a different claim protocol. During a rolling upgrade two workers can both run one operation, or an older worker can overwrite the newer record.

1. Pause new writes, drain in-flight work and stop every worker that can write to the store. Keep a backup and the provider references for unresolved operations.
2. Deploy the same compatible release across the worker pool. Preserve the store namespace, merchant identity, consent configuration and idempotency keys.
3. Reconcile outstanding provider calls against authoritative status before resuming submissions. Review identity and account mappings, then verify the expected tools with Doctor for an anonymous caller and each authenticated role.
4. To roll back, drain and stop the entire group again. Check the older version's state compatibility and account for transactions committed since the backup. Replaying a stale backup can duplicate a charge.

### Identity and request lifetime

Declare `Public: true` or explicit `Scopes` per tool. For a `GatewayKey`, omitted scopes grant full access and an empty array grants none. Ensure resource and prompt scopes are appropriate for each caller. A hidden tool returns the unknown-tool response before argument validation.

A `GatewayHandler` reads the authenticated `CallContext.Principal` and receives a request snapshot in `CallContext.Http`. Return results through the handler and use `ProgressAsync` for negotiated progress. Do not write a client response via the snapshot. Observe `CallContext.Cancellation` for all work and avoid retaining request-scoped services after cancellation. The client can already have its timeout response while work is unwinding.

`GatewayOptions.MaxSessions` defaults to 1,000 and `MaxSessionsPerPrincipal` to 100. Set `RateLimiter(trustProxy: true)` only behind a trusted edge that appends the observed client address and blocks direct traffic. A shared rate store outage temporarily falls back to process-local counters. Configure gateway limits accordingly.

Introspection IDs distinguish providers and distinguish a user from a client. By default the exact introspection endpoint identifies the provider. Set a unique, stable `IntrospectionOptions.Namespace` before deployment to preserve the mapping when endpoints change. Review stored owner IDs before migration. Temporary identity-provider failures return HTTP 503. Retry later under the same identity.

For human review use a shared atomic store, a shared random `ApprovalOptions.CsrfSecret` and an authenticated `AuthenticateApprover`. Set `SeparateRequester` for independent approval. `OnRequest` now returns a `Task`. Use it for notifications. Reviewer access still comes from the authenticated session. Treat arguments, evidence and approval URLs as sensitive.

### Storage and retention

Use the raw StackExchange.Redis database with an explicit, dedicated `RedisStateStore` prefix per deployment. The adapter refuses `WithKeyPrefix` wrappers because its raw `SCAN` commands need the same namespace as writes. Keep your application's multiplexer alive.

For SQLite and PostgreSQL, give `SqlStateStore` a connection factory. Reads omit expired rows. The first write and then every 64 writes attempt to remove up to 128 expired rows. Run `await store.PruneAsync(limit: 128)` during maintenance if your workload writes infrequently. This method only removes rows whose expiry has passed. Each call returns the count removed.

`new StateTaskStore(store)` retains A2A tasks indefinitely. To expire them after a day without writes, pass `new StateTaskStore(store, TimeSpan.FromDays(1))`. Choose a TTL longer than the longest active task and the period during which clients need its result. Each write renews it, including the final status update. Custom stores shared by multiple workers should implement `IAtomicAgentTaskStore` so concurrent completions cannot overwrite a cancellation.

Reserve IDs beginning with `agf-task-` for federation. Store the task and its delegation binding in state shared by the workers that serve it. AgentGate checks current scope, owner, tenant and endpoint on every delegated lookup, including completed tasks. Removing the peer or expiring its binding makes that task unavailable. A cancellation of an already completed task invokes the read handler for authorization and leaves the stored result unchanged.

## Experimental payment integrations

Use `AgentGate.Connect.Payments` with merchant-controlled prices, provider credentials and a durable journal. Keep simulation on a non-production loopback gateway. For isolated tests that need an explicit override, scope `AGENTGATE_ALLOW_SANDBOX=1` to that test process. Never set it on a production deployment.

- **Budget configuration.** Deserialize JSON with `System.Text.Json` into `SpendLimit[]` before constructing `SpendBudget`. Use one entry per currency, for example `{"currency":"USD","decimals":2,"perOperation":1000,"perWindow":5000,"windowSeconds":86400}`. This allows $10 per operation and $50 in a daily window across the store namespace. Omit unused caps. Zero blocks spending. JSON field names are exact, including case. Explicit nulls, repeated or unknown fields, negative caps and nonpositive windows are invalid. Both `currency` and `decimals` are required, even for zero-decimal assets.
- **Price resolution.** `IPriceResolver.PriceAsync(item, quantity, token)` returns the **exact total for the entire quantity** in minor units. For two $10 USD loaves return 2,000. For one return 1,000. `PaymentsSurface.QuoteAsync` compares both calls and requires matching currency and total equal to the single-unit price multiplied by quantity. It rejects quantity discounts and rounding differences. Calculate non-linear terms in the host and pass the authorized basket directly to the engine. Throw `InvalidQuoteException` only for a message you intend to show to the shopper. The HTTP and MCP endpoints hide other pricing failures.
- **Payment dispatch.** Preserve the idempotency key through retries. A timeout, lost response or interrupted persistence can leave an operation in `needs-reconcile`. Call `PaymentsEngine.ReconcileAsync(operationId)` against provider evidence before deciding what to do next. Keep the original reservation and consent in place while the result remains unknown. `ReceiptAsync` is a trusted host lookup. Check ownership and remove private fields before sharing a receipt.
- **MPP.** Set `IMppMethod.Idempotent` to true only when the verifier deduplicates by challenge ID, including after an uncertain result. Reserve `MppException("verification_failed")` for definitive refusal. Other failures can represent accepted payments. Retry delivery using the same proof and follow the recorded status.
- **AP2.** `Ap2Verifier` validates AgentGate's experimental **flat mandate profile only**. The published AP2 v0.2.0 nested `delegate_payload` and combined `open~~closed` layout are unsupported. Verify interoperability with your specific wallet before adoption. Configure wallet issuer keys, separate `trustedMerchantKeys` for the signed checkout, and a private receipt key. Verification signs receipts, so the pair requires a working signer. Missing merchant keys fail closed. Pass `checkoutJwt`, `checkout` and `payment` to `VerifyPairAsync` with the full authoritative basket and amount. Delegated mandates use separate `openCheckout` and `openPayment` arrays. The engine binds verified consent to one operation. A new idempotency key cannot authorize a second charge.

## Check the source and package

From the repository root, run `dotnet run --project sdks/dotnet/Checks -c Release` for the native regression suite. The checks use disposable local fixtures and simulated processors. To verify package metadata, licenses, third-party notices and the exact SDK assembly bundled by the tool, run the following against both packages from the same build.

```sh
python sdks/dotnet/Checks/check_notices.py path/to/AgentGate.Connect.Doctor.1.4.1.nupkg --sdk path/to/AgentGate.Connect.1.4.1.nupkg
```

Both packages include the MIT `LICENSE` and `notices/UNICODE-LICENSE.txt`. The tool also includes `THIRD-PARTY-NOTICES.txt` and the bundled runtime notices in `notices/`.

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)

## MCP connection analytics

Use [`McpAnalytics`](https://bdbrown4.github.io/agentgate/docs/mcp-analytics/) to
count discovery, initialization, tool lists and tool calls. Send increments
to your application's logger or inspect hourly totals in memory. The
gateway separates successful calls, errors, pending approvals and
cancellations. This feature is off by default. The SDK sends no telemetry
to an external service.
