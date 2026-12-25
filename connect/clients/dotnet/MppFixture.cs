using AgentGate.Connect;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
using System.Text.Json;
sealed partial class Consumer
{
    private sealed class ProofAdapter:IMppMethod
    {
        private readonly SandboxMppMethod sandbox=new("local-sandbox-only");
        public int Verifies,Deliveries;
        public JsonObject Capabilities()=>sandbox.Capabilities();
        public JsonObject Issue(string id)=>sandbox.Issue(id);
        public ValueTask<string> VerifyAsync(JsonObject challenge,JsonObject payload,CancellationToken token)
        {
            Interlocked.Increment(ref Verifies);
            return sandbox.VerifyAsync(challenge,payload,token);
        }
    }
    private async Task<object?> MppTest(JsonObject c)
    {
        var adapter=new ProofAdapter();
        var m=new Mpp(store,"review.example","fixture-mpp-key",[adapter],"sandbox",
            lease:TimeSpan.FromSeconds((double?)c["lease"]??30)){
            Clock=c["clock"]!=null?new AcpClock((long)c["clock"]!):TimeProvider.System};
        var item=c["value"];
        string s=item is JsonValue?item.ToString():"";
        try
        {
            switch((string?)c["action"])
            {
                case "constants":return new object[]{Mpp.Draft,Mpp.McpBinding,adapter.Capabilities()};
                case "parse":return Mpp.ParseChallenge(s);
                case "decode":return Mpp.DecodeCredential(s);
                case "serialize":return Mpp.SerializeChallenge(item!.AsObject());
                case "authorize":return Mpp.EncodeCredential(new JsonObject{["challenge"]=s,["payload"]=adapter.Issue((string)Mpp.ParseChallenge(s)["id"]!)});
                case "issue":
                    var o=c["options"];
                    return m.Issue(item!.AsObject(),(string?)o?["method"],(string?)o?["description"],(string?)o?["opaque"],(string?)o?["header"]);
                case "verify":return await m.VerifyAsync(s,c["request"]!.AsObject(),(string?)c["paymentMethod"]);
                case "outcome":return await m.OutcomeAsync(s);
                case "renew":return await m.RenewAsync(item!.AsObject());
                case "record":return await m.RecordAsync(item!.AsObject(),c["delivered"]!.AsObject());
                case "fail":return await m.FailAsync(item!.AsObject(),(string?)c["state"]??"failed");
                case "http":break;
                default:throw new Exception("unknown fixture");
            }
            bool auth=(bool?)c["auth"]==true;
            var g=new AgentGateway(new("Pay",Site,BasePath:"/api",Keys:auth?[new("alice"),new("bob")]:null));
            async ValueTask<JsonObject> Delivery(JsonObject info,CancellationToken ct)
            {
                Interlocked.Increment(ref adapter.Deliveries);
                if(c["delay"]!=null)await Task.Delay((int)c["delay"]!,ct);
                if(c["failure"]!=null)throw new Exception("private provider error");
                return new(){["source"]="report",["id"]=info["fulfillmentId"]!.DeepClone()};
            }
            new MppResource(m,"/report",new(175,new("USD",2)),async(req,ctx,ct)=>{
                var data=await Delivery(ctx,ct);
                var res=new HttpResponseMessage(System.Net.HttpStatusCode.Created){Content=new StringContent(data.ToJsonString(),System.Text.Encoding.UTF8,"application/json")};
                res.Headers.Add("x-report","ready");
                return res;
            }){
                Auth=auth,Method=(string?)c["verb"]??"GET",Description="Daily \"index\"",
                Request=c["custom"]==null?null:(_,_)=>ValueTask.FromResult(new JsonObject{["edition"]=c["custom"]!.DeepClone()}),
                OnDeliveryFailure=(_,_)=> (string?)c["failure"]=="throws"?throw new Exception("secret"):(string?)c["failure"]??"failed",
                McpTool=new("paid_report",new(){["type"]="object"},async(args,info,ct)=>{
                    var data=await Delivery(info,ct);data["arg"]=args["q"]?.DeepClone();
                    return new JsonObject{["data"]=data};
                })
            }.Mount(g);
            var output=JsonSerializer.SerializeToNode(await Exchange(g,c))!.AsObject();
            output["deliveries"]=adapter.Deliveries;
            output["verifies"]=adapter.Verifies;
            return output;
        }
        catch(MppException e){return new{refused=true,code=e.Code};}
    }
}
