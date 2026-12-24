using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Routing(JsonObject c)
    {
        string[] Items(string key) => c[key]!.AsArray().Select(v => (string)v!).ToArray();
        var g=new AgentGateway(new("Routes",Site, BasePath:"/api", Origins:Items("origins"),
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
