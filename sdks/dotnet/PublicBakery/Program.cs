using AgentGate.Connect;
using System.Text.Json.Nodes;
using System.Globalization;

var port = int.Parse(Environment.GetEnvironmentVariable("PORT") ?? "8000", CultureInfo.InvariantCulture);
var url = $"http://127.0.0.1:{port}";
const string name = "Example Bakery";
var token = Environment.GetEnvironmentVariable("AGENTGATE_PREVIEW_TOKEN") ?? throw new InvalidOperationException("Set AGENTGATE_PREVIEW_TOKEN.");
string[] read = ["inventory:read"];
var handler = new AgentGateway(new GatewayOptions(
    name, url, "Pickup quotes for a local bakery.", ServerName: "bakery", Version: "1.0.0",
    Instructions: "Use quote_cart for an estimate. No inventory is held and no payment is taken.",
    Keys: [new GatewayKey(token, "reader", read)], Origins: ["https://reader.example"],
    Guides: new(Agents: true, AgentsMarkdown: true, LlmsTxt: true, Tokens: true,
        Facts: new Dictionary<string, string> { ["Policy"] = "Pickup only." }),
    WebMcp: new("omit", "structured"),
    A2A: new(Public: true, Provider: new() { ["organization"] = name, ["url"] = url }, DocumentationUrl: url + "/agents",
        Skills: new JsonArray(new JsonObject { ["id"] = "plan", ["name"] = "Plan pickup", ["description"] = "Check pickup details." }),
        OnMessage: (message, call) => ValueTask.FromResult(new JsonObject
        {
            ["kind"] = "message", ["messageId"] = Guid.NewGuid().ToString(), ["role"] = "agent",
            ["parts"] = new JsonArray(new JsonObject { ["kind"] = "text", ["text"] = "Pickup only." },
                new JsonObject { ["kind"] = "data", ["data"] = new JsonObject { ["pickup"] = true } })
        }))));

var hints = new JsonObject { ["readOnlyHint"] = true, ["destructiveHint"] = false, ["idempotentHint"] = true, ["openWorldHint"] = false };
var input = JsonNode.Parse("""
    {"type":"object","additionalProperties":false,"required":["quantity"],
     "properties":{"quantity":{"type":"integer","minimum":1,"maximum":12},"sliced":{"type":"boolean","default":false}}}
    """)!.AsObject();
var output = JsonNode.Parse("""
    {"type":"object","additionalProperties":false,"required":["totalCents","currency","sliced"],
     "properties":{"totalCents":{"type":"integer"},"currency":{"type":"string"},"sliced":{"type":"boolean"},
                   "detail":{"type":"string","x-agentgate-compact":"omit"}}}
    """)!.AsObject();
handler.Tool(new GatewayTool("quote_cart", "Price a basket of sourdough loaves.", input,
    async (basket, call) =>
    {
        await call.ProgressAsync(1, 1, "Priced");
        var qty = (int)basket["quantity"]!.GetValue<double>();
        return new JsonObject
        {
            ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = $"Estimated total ${qty * 10}.00." }),
            ["structuredContent"] = new JsonObject { ["totalCents"] = qty * 1000, ["currency"] = "USD",
                ["sliced"] = basket["sliced"]?.GetValue<bool>() ?? false, ["detail"] = "Pickup only." }
        };
    }, Public: true, Title: "Quote a basket", OutputSchema: output, Annotations: hints));
handler.Tool(new GatewayTool("stock", "Read internal stock.",
    new JsonObject { ["type"] = "object", ["additionalProperties"] = false },
    (_, _) => ValueTask.FromResult(new JsonObject
    {
        ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = "8 loaves" }),
        ["structuredContent"] = new JsonObject { ["remaining"] = 8 }
    }), Scopes: read, Annotations: hints));

handler.Resource("bakery://policy", "Pickup policy", (_, _) =>
    ValueTask.FromResult(new JsonObject { ["contents"] = new JsonArray(new JsonObject
        { ["uri"] = "bakery://policy", ["mimeType"] = "text/plain", ["text"] = "Pickup only." }) }), "text/plain");
handler.Resource("bakery://orders", "Order instructions", (_, _) =>
    ValueTask.FromResult(new JsonObject { ["contents"] = new JsonArray(new JsonObject
        { ["uri"] = "bakery://orders", ["text"] = "Staff only." }) }), "text/plain", read);
var days = new JsonArray(new JsonObject { ["name"] = "day", ["required"] = true });
static ValueTask<JsonObject> Plan(JsonObject data, CallContext context) => ValueTask.FromResult(new JsonObject
{
    ["messages"] = new JsonArray(new JsonObject { ["role"] = "user",
        ["content"] = new JsonObject { ["type"] = "text", ["text"] = "Pickup on " + data["day"] } })
});
handler.Prompt("plan", Plan, "Plan pickup.", days);
handler.Prompt("staff", Plan, "Plan pickup.", days, read);

async Task Home(HttpContext c, Principal caller)
{
    handler.DiscoveryHeaders(c.Response.Headers, true, new("/index.md"));
    if (c.Request.Path == "/index.md" || AgentGateway.PrefersMarkdown(c.Request.Headers.Accept))
    {
        await AgentGateway.MarkdownPageAsync(c, $"# Example Bakery\n\nConnect via MCP at {url}/mcp\n\nPickup only.\n", true);
        return;
    }
    c.Response.ContentType = "text/html; charset=utf-8";
    await c.Response.WriteAsync("<!doctype html><html><head>" + handler.HeadTags(true, "/index.md") +
        $"</head><body><h1>Example Bakery</h1><p>Connect via MCP at <a href=\"/mcp\">{url}/mcp</a></p>" +
        handler.AgentNotice(true) +
        "<a href=\"/.well-known/mcp-server-card.json\">MCP tool card</a> <a href=\"/.well-known/agent-card.json\">A2A card</a></body></html>");
}
handler.Route("GET", "/webmcp.mjs", async (c, _) =>
{
    c.Response.ContentType = "text/javascript";
    await c.Response.WriteAsync(AgentGateway.WebMcpLoader());
});
handler.Route("HEAD", "/", Home).Route("HEAD", "/index.md", Home);
handler.Route("GET", "/", Home).Route("GET", "/index.md", Home);
var builder = WebApplication.CreateBuilder();
builder.WebHost.UseUrls(url);
builder.Logging.SetMinimumLevel(LogLevel.Warning);
var app = builder.Build();
handler.Map(app);
// The example owns this whole origin. Embedded gateways leave unknown
// paths to the host, which chooses how to respond to a missing page.
app.MapFallback("/{**path}", () => Results.NotFound(new { error = "not_found" }));
await app.RunAsync();
