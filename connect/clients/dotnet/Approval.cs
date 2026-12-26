using AgentGate.Connect;
using System.Text.Json.Nodes;
using System.Text;

sealed partial class Consumer
{
    private const string Site = "https://review.example";
    private static Principal? Reviewer(string? name) => string.IsNullOrEmpty(name) ? null : new(name,name,
        name == "admin" ? ["approvals:admin"] : [], Tenant:name == "outside" ? "other" : "bakery");

    private static Task<object> Exchange(AgentGateway g, JsonObject c)=>Exchange(g.HandleAsync,c);

    private static async Task<object> Exchange(RequestDelegate handle, JsonObject c)
    {
        var h = new DefaultHttpContext();
        var target = new Uri(Site + (string)c["path"]!);
        h.Request.Scheme = target.Scheme;
        h.Request.Host = new HostString(target.Authority);
        h.Request.Path = target.AbsolutePath;
        if ((bool?)c["rawTarget"] == true)
            h.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpRequestFeature>()!.RawTarget = target.PathAndQuery;
        h.Request.QueryString = new QueryString(target.Query);
        h.Request.Method = (string)c["method"]!;
        h.Connection.RemoteIpAddress = System.Net.IPAddress.Parse((string?)c["remote"] ?? "127.0.0.1");
        foreach (var field in c["headers"]!.AsObject()) h.Request.Headers[field.Key] = (string?)field.Value;
        using var content = new MemoryStream(Encoding.UTF8.GetBytes((string?)c["body"] ?? ""));
        h.Request.Body = content;
        h.Request.ContentLength = content.Length;
        using var response = new MemoryStream();
        h.Response.Body = response;
        await handle(h);
        return new {status=h.Response.StatusCode, body=Encoding.UTF8.GetString(response.ToArray()),
            headers=h.Response.Headers.ToDictionary(x=>x.Key.ToLowerInvariant(), x=>x.Value.ToString())};
    }

    private async Task<object?> Approvals(JsonObject c)
    {
        if ((string?)c["action"] == "http")
        {
            var mounted = new ApprovalGate(store, new(Path:"/review", CsrfSecret:"fixture-only",
                SeparateRequester:true, Require:["reserve"], Describe:(_,_)=>"Hold <one> loaf.",
                AuthenticateApprover:(bool?)c["noSession"] == true ? null :
                    (h,_)=>ValueTask.FromResult(Reviewer(h.Request.Headers["x-reviewer"].ToString())),
                Channels:[new("offline",(_,_)=>ValueTask.FromResult<JsonObject?>(null)),
                          new("host",(d,_)=>ValueTask.FromResult<JsonObject?>((bool?)d.Arguments?["channel"] == true
                              ? JsonNode.Parse("""{"content":[{"type":"text","text":"Sent"}],"isError":true}""")!.AsObject() : null))]));
            var events = new List<McpCount>();
            var metrics = c["analytics"] == null ? null : new McpAnalytics(
                classify:r=>r.Headers["x-hint"].ToString() is "throw" ? throw new Exception("classifier offline") : r.Headers["x-hint"].ToString(),
                onCount:row=>{events.Add(row); throw new Exception("sink offline");});
            var g = new AgentGateway(new("Approval test",Site,BasePath:"/api",Approvals:mounted,
                Verify:(key,_)=>ValueTask.FromResult(key is "alice" or "bob" ? Reviewer(key) : null))
                { McpAnalytics = metrics });
            g.Tool(new("reserve","Request a hold",new JsonObject{["type"]="object"},
                async (args,_)=>new JsonObject { ["executed"]=await store.IncrAsync("effects"), ["units"]=args["units"]?.DeepClone() },
                Public:true, ParseInput:(args,_)=>ValueTask.FromResult(args["quantity"] is JsonValue quantity
                    ? new JsonObject{ ["units"] = int.Parse((string)quantity!) } : args)));
            if (metrics != null)
            {
                g.Tool(new("quote","Local quote",new JsonObject{["type"]="object"},
                    (args,_)=>ValueTask.FromResult(new JsonObject { ["isError"]=(bool?)args["fail"] == true,
                    ["structuredContent"]=JsonNode.Parse("""{"approval":{"status":"pending"}}"""),
                    ["content"]=JsonNode.Parse("""[{"type":"text","text":"private"}]""") }),Public:true));
                var responses = new List<object>();
                foreach (var request in c["analytics"]!.AsArray()) responses.Add(await Exchange(g, request!.AsObject()));
                return new {events, snapshot=metrics.Snapshot(), responses};
            }
            return await Exchange(g,c);
        }
        var gate = new ApprovalGate(store,new(TtlMs:(int?)c["ttlMs"]??300_000,PendingLimit:(int?)c["limit"]??100,
            Url:id=>Site+"/api/review/"+id));
        var id = (string?)c["id"] ?? "";
        return (string?)c["action"] switch
        {
            "check" => await gate.CheckAsync(Reviewer((string?)c["caller"])!, (string)c["tool"]!, c["args"],
                (string?)c["revision"], (bool?)c["independent"]==true),
            "get" => await gate.GetAsync(id),
            "decide" => await gate.DecideAsync(id,(string)c["decision"]!,Reviewer((string?)c["reviewer"])),
            "revoke" => await gate.RevokeAsync(id),
            _ => throw new ArgumentException("Unknown approval action")
        };
    }
}
