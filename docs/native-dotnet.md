# .NET and ASP.NET Core

Mount the native gateway on an ASP.NET Core application and use the .NET Doctor from a second process. Kestrel owns the HTTP connection. Tool registration, discovery, validation and execution all run in the .NET application.

The example prices two sliced loaves at $10 each. It binds only to `127.0.0.1`, stores no orders and contacts no external service. Run one example at a time. The only active business tool is `quote_cart`. Its price is fixed in the handler, so a caller cannot supply a different price.

Use `AgentGate.Connect.Testing.ReadOnlyContract.RunAsync` to [check one read-only operation](contract-testing.md) over MCP, WebMCP and A2A. In an isolated fixture, supply an independent state observer and a browser driver. The test checks the same expected result on each route and stops if monitored state changes.

Use `AgentGate.Connect.TransactionJournal` to [share one approved purchase across routes](transactions.md). In a disposable fixture, `AgentGate.Connect.Testing.TransactionContract.RunAsync` checks the receipt and independently observed effects after concurrent attempts, a lost reply or cancellation. A durable store and a provider lookup are required for recovery across workers.

## Install the SDK

Use the .NET 10 SDK. Add the [NuGet library](https://www.nuget.org/packages/AgentGate.Connect) to the app and pin the [Doctor tool](https://www.nuget.org/packages/AgentGate.Connect.Doctor) in a local manifest. Start in a new project directory.

```sh
dotnet new web --no-https --framework net10.0 -o Bakery
dotnet add Bakery/Bakery.csproj package AgentGate.Connect --version 1.4.1
dotnet new tool-manifest
dotnet tool install --local AgentGate.Connect.Doctor --version 1.4.1
```

The project uses `Microsoft.NET.Sdk.Web`, implicit usings and nullable reference types. The library is `AgentGate.Connect`. The separate `AgentGate.Connect.Doctor` tool offers a command-line host for the same Doctor engine included in the library.

## Register the tool

Save the following file as `Bakery/Program.cs`. The quantity is a required integer between 1 and 12. An omitted `sliced` value means false. Additional properties are rejected. `readOnlyHint` describes the operation to clients. The explicit public setting controls access.

```csharp
using System.Text.Json.Nodes;
using AgentGate.Connect;

var port = int.Parse(Environment.GetEnvironmentVariable("PORT") ?? "8010");
var url = $"http://127.0.0.1:{port}";
var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls(url);
var app = builder.Build();
var gateway = new AgentGateway(new GatewayOptions(
    "Example Bakery", url, Disabled: ["a2a"]));

var input = JsonNode.Parse("""
    {
      "type": "object",
      "properties": {
        "quantity": { "type": "integer", "minimum": 1, "maximum": 12 },
        "sliced": { "type": "boolean" }
      },
      "required": ["quantity"],
      "additionalProperties": false
    }
    """)!.AsObject();

gateway.Tool(new GatewayTool("quote_cart",
    "Price a pickup order without reserving stock.", input,
    (basket, context) =>
    {
        int cents = (int)basket["quantity"]!.GetValue<double>() * 1000;
        return ValueTask.FromResult(new JsonObject
        {
            ["content"] = new JsonArray(new JsonObject
            {
                ["type"] = "text", ["text"] = $"Estimated total ${cents / 100}.00."
            }),
            ["structuredContent"] = new JsonObject
            {
                ["totalCents"] = cents,
                ["currency"] = "USD",
                ["sliced"] = basket["sliced"]?.GetValue<bool>() ?? false
            }
        });
    }, Public: true, Annotations: new JsonObject
    {
        ["readOnlyHint"] = true, ["destructiveHint"] = false
    }));

gateway.Route("GET", "/", async (context, caller) =>
{
    context.Response.ContentType = "text/html; charset=utf-8";
    await context.Response.WriteAsync(
        $"<!doctype html><html><head>{gateway.HeadTags(true)}</head><body>" +
        "<h1>Example Bakery</h1>" +
        $"<p>Connect at <a href='/mcp'>{url}/mcp</a></p>" +
        "<a href='/.well-known/mcp-server-card.json'>MCP tool card</a>" +
        $"{gateway.AgentNotice(true)}</body></html>");
});
gateway.Map(app);
await app.RunAsync();
```

`GatewayTool` receives a validated `JsonObject` and a `CallContext`. The code reads the quantity after schema validation and multiplies integer units. The two output shapes help both conversational and programmatic clients. `Map` connects the gateway to the application's route table.

## Start the server

```sh
dotnet run --project Bakery --no-launch-profile
```

Leave the server running. In a second terminal, open the catalog at `http://127.0.0.1:8010/.well-known/ai-catalog.json` and the connection card at `http://127.0.0.1:8010/mcp/server-card`. The card advertises `http://127.0.0.1:8010/mcp`. The example leaves A2A disabled until you have an agent skill to expose. If `PORT` is set, substitute its value for `8010` throughout.

## Quote a cart

Save this request as `quote.json` in your second terminal's working directory.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "quote_cart",
    "arguments": { "quantity": 2, "sliced": true }
  }
}
```

```sh
curl -sS -H "Content-Type: application/json" -H "Accept: application/json" --data-binary "@quote.json" http://127.0.0.1:8010/mcp
```

On Windows PowerShell, use `curl.exe`. The response has `result.structuredContent.totalCents = 2000`, `currency = "USD"` and `sliced = true`. Try a quantity of `13` or `"2"`. Both give JSON-RPC error `-32602` before the price function runs. This example sends a single request to a gateway that accepts stateless requests. A general MCP client should negotiate the revision and respect any session ID it receives.

## Inspect with .NET Doctor

Open a second terminal in the directory containing the tool manifest. After cloning a project with an existing manifest, run `dotnet tool restore` once.

```sh
dotnet tool run agentgate-doctor-dotnet -- http://127.0.0.1:8010 --disable a2a --expect-tools quote_cart --json
```

With a global install, the command is `agentgate-doctor-dotnet`. In a test, use `await new Doctor().CheckAsync(url, options, cancellationToken)` and inspect the report's `Checks` and `ExitCode`.

Look for exit code `0`, `assessments.connection.outcome` equal to `"ready"` and `toolCalls` equal to `0`. Doctor follows discovery and lists the tool. The preceding curl request is what runs the quote. The home page includes generated head tags, a visible endpoint and links to the catalog and tool card so a reader can find them without JavaScript.

Use the full bakery example below to add negotiated Markdown, guides, a scoped stock tool and an A2A skill. Stop this server with Ctrl+C when finished.

## Mount it in an existing application

- Construct the gateway once during startup. Keep the registered options stable. Register routes before `app.RunAsync()`. Prefer a single mount. To use your own dispatch middleware, check `MatchesPath` and call `HandleAsync` only for gateway requests.
- Use `BasePath` for a retained external path prefix. When a reverse proxy strips a prefix, check the card's advertised URL against the actual public route and account for the rewrite in your routing.
- Forward `context.Cancellation` to database and HTTP calls. Read the verified `context.Principal` and validate ownership of any record fetched using user-controlled IDs.
- ASP.NET scoped services belong to the current request. Resolve them inside the request or service scope. Avoid retaining a scoped database context in the startup delegate.
- Use `SqlStateStore.SQLite`, `SqlStateStore.Postgres` or `RedisStateStore` when state must outlive a process. Coordinate the repository and schema names across workers.

[The complete ASP.NET Core example](../sdks/dotnet/PublicBakery/Program.cs) adds a protected stock tool, prompts, resources, a rendered home page, content negotiation and a pickup skill.

For deeper configuration, see [identity and limits](native-identity.md), [parsers, hooks and timeouts](native-tools.md), [site discovery](native-discovery.md) and the [SDK comparison](language-reference.md). The [private service option](connect.md) is useful when a separate process owns your public routes.
