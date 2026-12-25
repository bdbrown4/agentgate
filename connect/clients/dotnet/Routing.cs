using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Routing(JsonObject c)
    {
        string[] Items(string key) => c[key]!.AsArray().Select(v => (string)v!).ToArray();
        var counter = c["counter"]?.ToJsonString();
        Func<string,long>? count = counter switch
        {
            "\"bytes\"" => body => System.Text.Encoding.UTF8.GetByteCount(body) + 7,
            _ when long.TryParse(counter, out var n) => _ => n,
            _ => null
        };
        var g=new AgentGateway(new((string?)c["siteName"] ?? "Routes", Site, BasePath:"/api", Origins:Items("origins"),
            Description:(string?)c["description"] ?? "", ServerName:(string?)c["server"]?["name"],
            Version:(string?)c["server"]?["version"] ?? "1.0.0", ProtocolVersions:c["versions"] == null ? [] : Items("versions"),
            Instructions:(string?)c["instructions"], A2A:new(Skills:c["skills"]?.AsArray()),
            Guides:new(true, true, (bool?)c["rich"] == true, counter == "true", CountTokens:count),
            AllowPrivateNetwork:(bool)c["private"]!, Required:true, Keys:[new("read")]));
        static GatewayRoute Render(string label) => (ctx, _) => {
            ctx.Response.Headers["X-Renderer"]=label;
            return ctx.Response.WriteAsync(label);
        };
        g.Route("GET", "/stock/*", Render("first"))
          .Document("/stock/today", Render("shadowed"))
          .Document("/notice/", Render("shared"))
          .Document("/report", Render("private"), authenticated:true)
          .Route("ANY","/v1/*", Render("any"));
        List<object> replies=[];
        foreach (var req in c["requests"]!.AsArray()) replies.Add(await Exchange(g,req!.AsObject()));
        return new {paths=Items("paths").Select(p=>new[]{g.MatchesPath(p),g.IsDocument(p)}).ToArray(),replies};
    }
}
