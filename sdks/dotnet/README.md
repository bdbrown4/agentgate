# AgentGate Connect for .NET

This preview uses the official MCP C# SDK to expose typed .NET 10 methods over a private ASP.NET Core listener. The [AgentGate gateway](https://bdbrown4.github.io/agentgate/docs/connect/) handles public discovery, credentials and caller access.

```csharp
using AgentGate.Connect;

var service = new ConnectServer("bakery", "AGENTGATE_BAKERY_TOKEN")
    .Tool("price", "Quote a price in cents.", Access.Public(readOnly: true),
        (int quantity) => new { totalCents = checked(quantity * 1000) });
var builder = WebApplication.CreateBuilder();
service.AddTo(builder.Services);
var app = builder.Build();
service.Map(app);
await app.RunAsync("http://127.0.0.1:8001");
```

From [sdks/dotnet](https://github.com/bdbrown4/agentgate/tree/main/sdks/dotnet), use `dotnet run --project Bakery -- --source 8001` to generate the source for review. Set a fresh random service token in the environment and run `dotnet run --project Bakery -- 8001`. The example uses a project reference.

Each tool needs `Access.Public()` or `Access.Scoped(["inventory:read"])`. Register all tools before `Source` or `AddTo`. Use one dedicated application per service. The private token permits every tool. Keep it separate from gateway client keys. Replace the reviewed source and restart the gateway when policy changes.

Pass `rejectUnknownArguments: true` to `Tool` for a fixed set of named parameters. This sets `additionalProperties: false` on the input schema and uses the .NET serializer's `UnmappedMemberHandling.Disallow` setting for that tool. The default preserves the MCP SDK's argument handling.

## Native Doctor

`AgentGate.Connect` includes the C# inspection API. The companion `AgentGate.Connect.Doctor` .NET tool exposes the same code as `agentgate-doctor-dotnet`. To run from source, use `dotnet run --project DoctorCli -- https://shop.example --front-door` with a site you operate.

```csharp
using AgentGate.Connect;

var doctor = new Doctor(expectTools: ["bakery__quote_cart"]);
var result = await doctor.CheckAsync("http://127.0.0.1:3000", new SiteOptions(DomainRoot: true));
Console.WriteLine(result.ToJson());
return result.ExitCode;
```

`CheckStdioAsync(["./server"])` starts a trusted executable directly and lists tools without invoking them. Neither entry point needs Node or the gateway. The [native Doctor guide](https://bdbrown4.github.io/agentgate/docs/native-doctor/) covers explicit functional cases and limits.

[Complete example](https://github.com/bdbrown4/agentgate/blob/main/sdks/dotnet/Bakery/Program.cs) · MIT
