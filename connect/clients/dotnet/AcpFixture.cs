using AgentGate.Connect;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
using System.Text.Json;
sealed partial class Consumer
{

    private sealed class AcpClock(long ms):TimeProvider
    {
        public override DateTimeOffset GetUtcNow()=>DateTimeOffset.FromUnixTimeMilliseconds(ms);
    }
    private async Task<object> AcpChecks(JsonObject c)
    {
        var sandbox=new SandboxMethod(c["behaviors"]?.AsArray().Select(s=>(string)s!));
        var gate=(bool?)c["approvals"]==true?new ApprovalGate(store,new(Url:id=>Site+"/consent/"+id)):null;
        var engine=new PaymentsEngine(store,[sandbox]){Approvals=gate};
        static Principal? Resolve(string key)
        {
            if(key is not ("alice" or "bob" or "viewer" or "denied"))return null;
            var who=key=="bob"?"bob":"alice";
            return new(who,who,key switch{"viewer"=>["payments:read"],"denied"=>[],_=>["payments:pay"]});
        }
        var g=new AgentGateway(new("Merchant",Site,BasePath:"/api",Required:true,Verify:(k,_)=>ValueTask.FromResult(Resolve(k))));
        var usd=new MoneyFormat("USD",2);
        var m=new SandboxAcpMerchant(new Dictionary<string,SandboxAcpProduct>{
            ["tea"]=new("Tea",new(125,usd)),["bread"]=new("Bread",new(460,usd))
        },name:"Local shop",shipping:new(100,usd),tokenSecret:"test-only")
        {SignCheckout=(t,_)=>ValueTask.FromResult<string?>($"test-{t["id"]}-{t["revision"]}")};
        new AcpSurface(engine,m,store){Clock=new AcpClock((long)c["clock"]!),Method=_=>"sandbox"}.Mount(g);
        var token=m.IssueToken((string?)c["tokenOwner"]??"alice",(string?)c["tokenSession"]);
        if(c["body"] is not null)c["body"]=((string)c["body"]!).Replace("TEST_TOKEN",token);
        var result=JsonSerializer.SerializeToNode(await Exchange(g,c))!.AsObject();
        if((bool?)c["repeat"]==true)result["repeated"]=JsonSerializer.SerializeToNode(await Exchange(g,c));
        if(result.ToJsonString().Contains(token))throw new Exception("token in response");
        result["dispatches"]=sandbox.Dispatches.Length;
        result["captures"]=sandbox.Captures;
        return result;
    }
}
