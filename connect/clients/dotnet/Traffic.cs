using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Traffic(JsonObject c)
    {
        static string[] Values(JsonNode? n) => n?.AsArray().Select(x=>(string)x!).ToArray() ?? [];
        static HttpRequest Request(string method,string path)
        {
            var r = new DefaultHttpContext().Request;
            var uri = new Uri(Site+path);
            r.Method = method;
            r.Path = uri.AbsolutePath;
            r.QueryString = new QueryString(uri.Query);
            r.Scheme = uri.Scheme;
            r.Host = new HostString(uri.Authority);
            return r;
        }
        try
        {
            if ((string?)c["action"] == "count")
            {
                var events = new List<AgentCount>();
                var counter = new AgentCounter((string)c["basePath"]!,(bool)c["domainRoot"]!,(int)c["hours"]!,v=>{
                    events.Add(v);
                    if ((bool?)c["broken"] == true) throw new InvalidOperationException("offline");
                });
                var reqs = c["requests"]!.AsArray().Select(row=>Request((string)row![0]!, (string)row[1]!)).ToArray();
                foreach (var row in c["calls"]!.AsArray()) counter.Record(reqs[(int)row![0]!],(int)row[1]!,
                        row[2]==null ? null : reqs[(int)row[2]!],(bool)row[3]!);
                return new {events,snapshot=counter.Snapshot()};
            }
            var g = new AgentGateway(new("Bakery",Site,BasePath:"/api",Guides:new(Agents:true,AgentsMarkdown:true),
                Disabled:Values(c["off"])));
            if ((bool?)c["custom"]==true) g.Route("GET","/llms.txt",(x,_)=>x.Response.WriteAsync("secret"));
            object? seen = null;
            RequestDelegate? render = (bool?)c["render"] == true ? async ctx=>{
                var req = ctx.Request;
                seen = new {method=req.Method,url=req.Scheme+"://"+req.Host+req.Path+req.QueryString,
                    headers=req.Headers.Where(x=>!string.Equals(x.Key,"Host",StringComparison.OrdinalIgnoreCase))
                        .ToDictionary(x=>x.Key.ToLowerInvariant(),x=>x.Value.ToString())};
                if (c["extra"] is JsonObject extra) foreach(var item in extra) ctx.Response.Headers[item.Key] = (string?)item.Value;
                await ctx.Response.WriteAsync("static");
            } : null;
            var handler = g.PublicDocumentHandler(new(Values(c["documents"]),Values(c["origins"]),
                c["signals"]!.AsObject().ToDictionary(x=>x.Key,x=>(string)x.Value!),render));
            var h = Request((string)c["method"]!, (string)c["path"]!).HttpContext;
            foreach(var pair in c["headers"]!.AsObject()) h.Request.Headers[pair.Key] = (string?)pair.Value;
            using var output = new MemoryStream();
            h.Response.Body = output;
            if (!await handler(h)) return new {skip=true};
            return new {seen,status=h.Response.StatusCode,body=output.Length>0,
                headers=h.Response.Headers.ToDictionary(x=>x.Key.ToLowerInvariant(),x=>x.Value.ToString())};
        }
        catch (ArgumentException) {return new {invalid=true};}
    }
}
