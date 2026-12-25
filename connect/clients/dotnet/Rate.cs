using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private async Task<object> Rate(JsonObject c)
    {
        var checkedCount = 0;
        var rate = new RateLimiter((int)c["max"]!, (int)c["windowMs"]!, (bool?)c["local"] == true ? null : store,
            (bool?)c["trust"] == true);
        var parallel = (bool?)c["parallel"] == true;
        var g = new AgentGateway(new("Quota test",Site,Keys:[new("static")], Required:(bool?)c["required"] == true,
            RateLimit:rate, Verify:async (key,_)=>{
                Interlocked.Increment(ref checkedCount);
                if (parallel) await Task.Delay(150);
                return key is "alice" or "bob" or "renewed" ? Reviewer(key == "renewed" ? "alice" : key) : null;
            }));
        var requests = c["requests"]!.AsArray();
        var replies = new List<object>();
        if (parallel) replies.AddRange(await Task.WhenAll(requests.Select(req=>Exchange(g,req!.AsObject()))));
        else foreach (var req in requests) replies.Add(await Exchange(g, req!.AsObject()));
        return new { @checked=checkedCount, replies };
    }
}
