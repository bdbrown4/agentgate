using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> HostView(JsonObject c)
    {
        if ((bool?)c["constants"] == true)
            return new { paths = AgentGateway.DocumentPaths, schema = AgentGateway.ServerCardSchemaUrl,
                mandates = AgentGate.Connect.Payments.Ap2Verifier.MandateTypes,
                media = new[] { AgentGateway.McpServerCardType, AgentGateway.A2AAgentCardType, AgentGateway.AiCatalogType } };
        var keys = c["keys"]!.AsArray().Select(k => new GatewayKey((string)k!["key"]!, (string?)k["name"],
            k["scopes"]!.AsArray().Select(s => (string)s!).ToArray())).ToArray();
        var g = new AgentGateway(new GatewayOptions("Host", Site, BasePath: "/api", Keys: keys,
            Required: (bool)c["required"]!, ServerCardUrl: (string?)c["card"], Version: "1.0.0"));
        static ValueTask<JsonObject> Unused(JsonObject data, CallContext ctx) =>
            throw new InvalidOperationException("Discovery must not invoke a handler");
        g.Tool(new GatewayTool("price", "", new() { ["type"] = "object" }, Unused, Public: true));
        g.Tool(new GatewayTool("reserve", "", new() { ["type"] = "object" }, Unused, Scopes: ["read", "edit"]));
        g.Resource("shop://menu", "Menu", Unused, scopes: ["read"]);
        g.Prompt("browse", Unused, scopes: ["read"]);
        if (c["path"] != null) return await Exchange(g, c);
        var h = new DefaultHttpContext();
        h.Request.Method = "GET";
        h.Request.Path = "/host";
        h.Request.Scheme = "https";
        h.Request.Host = new HostString("review.example");
        foreach (var field in c["headers"]!.AsObject()) h.Request.Headers[field.Key] = (string?)field.Value;
        using var response = new MemoryStream();
        h.Response.Body = response;
        var p = await g.RequireAuthAsync(h);
        if (p == null) return new { status = h.Response.StatusCode, challenge = h.Response.Headers.WWWAuthenticate.ToString() };
        var d = g.DecideToolCall(p, "reserve")!;
        return new { id = p.Anonymous ? "guest" : p.Id, name = p.Name, scopes = p.Scopes, anonymous = p.Anonymous,
            allow = d.Allowed, reason = d.Reason, requiredScopes = d.RequiredScopes ?? [],
            visible = g.Visible("tools", p).Select(t => (string)t!["name"]!), price = g.DecideToolCall(p, "price")!.Allowed,
            resource = g.CanRead(p, "resources", "shop://menu"), prompt = g.CanRead(p, "prompts", "browse"),
            unknown = g.DecideToolCall(p, "missing") != null || g.CanRead(p, "prompts", "missing"),
            card = g.McpServerCardUrl() };
    }
}
