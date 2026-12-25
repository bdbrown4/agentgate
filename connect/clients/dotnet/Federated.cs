using AgentGate.Connect;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Collections.Concurrent;
using System.Text.Json;
sealed partial class Consumer
{

    private async Task<object> Federated(JsonObject c)
    {
        int checks=0,credentials=0;
        var events=new ConcurrentQueue<JsonObject>();
        FederationInventory? recorder=null;
        var options=new JsonSerializerOptions{PropertyNameCaseInsensitive=true};
        ValueTask<bool> Enabled(CancellationToken token){
            var count=Interlocked.Increment(ref checks);
            if((string?)c["switch"]=="error")throw new InvalidOperationException();
            return ValueTask.FromResult((string?)c["switch"]!="stop"||count<=(int)c["stopAt"]!);
        }
        ValueTask<IReadOnlyDictionary<string,string>> Service(CancellationToken token)
        {
            Interlocked.Increment(ref credentials);
            return ValueTask.FromResult<IReadOnlyDictionary<string,string>>(new Dictionary<string,string>{
                ["authorization"]="Bearer operator",["x-service"]="gateway",["cookie"]="host-only",["host"]="no-site.invalid",
                ["mcp-session-id"]="bogus",["proxy-authorization"]="private",["mcp-name"]="bogus",["a2a-version"]="bogus"
            });
        }
        try{
            if((string?)c["action"]=="diff")
                return FederationInventory.Compare(c["approved"]!.AsObject(),c["candidate"]!.AsObject());
            var config=new GatewayOptions("Federation",Site,Keys:(bool?)c["noIdentity"]==true?null:
                [new("alice",Scopes:["read","talk"]),new("bob",Scopes:["talk"])],Required:(bool?)c["required"]==true,
                A2A:new(Store:new StateTaskStore(store),Scopes:c["scopes"]?.Deserialize<string[]>(),
                    OnMessage:(bool?)c["fallback"]==true?(_,_)=>ValueTask.FromResult(new JsonObject{
                        ["kind"]="message",["role"]="agent",["messageId"]="here",["parts"]=new JsonArray(new JsonObject{["kind"]="text",["text"]="local"})}):null),
                Disabled:c["surfaces"]?.AsObject().Where(kv=>(bool?)kv.Value==false).Select(kv=>kv.Key).ToArray(),
                Approvals:c["approval"]==null?null:new ApprovalGate(store,new(Require:c["approval"]?.Deserialize<string[]>())));
            if (config.Keys != null && c["tenant"] is JsonValue scope && scope.TryGetValue<string>(out var tenant))
            {
                // Hold the default key identity constant across tenant changes.
                var id = Convert.ToHexStringLower(SHA256.HashData("alice"u8))[..8];
                var user = new Principal("key:" + id, "key-" + id, ["read", "talk"], Tenant: tenant);
                config = config with
                {
                    Keys = [new("bob", Scopes: ["talk"])],
                    Verify = (key, _) => ValueTask.FromResult(key == "alice" ? user : null)
                };
            }
            var review=c["review"]!.Deserialize<FederationReview>(options)!;
            var mcp=c["mcp"]?.Deserialize<FederatedMcp[]>(options)??[];
            var a2a=c["a2a"]?.Deserialize<FederatedA2A[]>(options)??[];
            if((bool?)c["service"]==true)
            {
                mcp=mcp.Select(m=>m with {Headers=Service}).ToArray();
                a2a=a2a.Select(m=>m with {Headers=Service}).ToArray();
            }
            var cfg=new FederationOptions(mcp,a2a,new(c["origins"]?.Deserialize<string[]>(),(bool?)c["enabled"],
                c["switch"]!=null?Enabled:null,events.Enqueue),Store:store);
            if((string?)c["action"]=="plan")return Federation.Plan(config,cfg,review);
            recorder=new FederationInventory(review);
            var g=await Federation.CreateGatewayAsync(config,cfg with{Inventory=recorder});
            var replies=new List<object>();
            foreach(var req in c["requests"] as JsonArray??[])replies.Add(await Exchange(g,req!.AsObject()));
            await Task.Delay((int?)c["settleMs"]??5);
            return new{replies,events,credentials,checks,plan=recorder.Plan(),snapshot=recorder.Snapshot(),summary=recorder.Summary()};
        }catch{
            if(recorder!=null)try{
                await Task.Delay(10);
                return new{invalid=true,credentials,checks,events,snapshot=recorder.Snapshot(),summary=recorder.Summary()};
            }catch(ArgumentException){}
            return new{invalid=true,credentials,checks};
        }
    }
}
