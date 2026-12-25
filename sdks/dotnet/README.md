# AgentGate Connect for .NET

Host a public [AgentGate](https://github.com/bdbrown4/agentgate) gateway directly in ASP.NET Core on .NET 10. `AgentGate.Connect` includes an independent C# Doctor and an optional private listener built on the MCP C# SDK. The `AgentGate.Connect.Doctor` tool runs the same Doctor from the command line. Both packages work without Node.

This is a **0.1.0 preview**. Pin the checkout or candidate you review. The [SDK comparison](https://bdbrown4.github.io/agentgate/docs/language-reference/) maps the TypeScript APIs to their .NET counterparts.

## Serve a public gateway

Reference `sdks/dotnet/AgentGate.Connect/AgentGate.Connect.csproj` in your web project. Construct `AgentGateway` from `GatewayOptions`, register `GatewayTool` delegates and call `gateway.Map(app)` during startup. The [C# walkthrough](https://bdbrown4.github.io/agentgate/docs/native-dotnet/) includes the complete ASP.NET Core host, JSON schema and cancellation handling. Shared database adapters take application-provided connections.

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

`AgentGate.Connect` includes the C# inspection API. The companion `AgentGate.Connect.Doctor` .NET tool exposes the same code as `agentgate-doctor-dotnet`. To run from source, use `dotnet run --project DoctorCli -- https://shop.example --front-door` with a site you operate.

```csharp
using AgentGate.Connect;

var doctor = new Doctor(expectTools: ["quote_cart"]);
var result = await doctor.CheckAsync("http://127.0.0.1:8000", new SiteOptions(DomainRoot: true));
Console.WriteLine(result.ToJson());
return result.ExitCode;
```

`CheckStdioAsync(["./server"])` starts a trusted executable directly and lists tools without invoking them. Neither entry point needs Node or the gateway. The [native Doctor guide](https://bdbrown4.github.io/agentgate/docs/native-doctor/) covers explicit functional cases and limits.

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

## Next steps

- [Tools and parsers](https://bdbrown4.github.io/agentgate/docs/native-tools/) and [identity and approvals](https://bdbrown4.github.io/agentgate/docs/native-identity/)
- [Discovery, WebMCP and Markdown](https://bdbrown4.github.io/agentgate/docs/native-discovery/)
- [Federation](https://bdbrown4.github.io/agentgate/docs/native-federation/) and [OpenAPI import](https://bdbrown4.github.io/agentgate/docs/native-openapi/)
- [UCP shopping](https://bdbrown4.github.io/agentgate/docs/native-ucp/) and [experimental payments](https://bdbrown4.github.io/agentgate/docs/native-payments/)

[MIT license](https://github.com/bdbrown4/agentgate/blob/main/LICENSE)
