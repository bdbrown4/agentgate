using AgentGate.Connect;
using System.Text.Json.Nodes;
using AgentGate.Connect.Payments;
using System.Text.Json;
sealed partial class Consumer
{

    private static Principal PaymentUser(string name)=>new(name,name,name switch
    {
        "viewer"=>["payments:read"],"buyer"=>["payments:pay"],_=>["payments:read","payments:pay"]
    });
    private async Task<object> PaymentChecks(JsonObject c)
    {
        var method=new SandboxMethod(c["behaviors"]?.AsArray().Select(s=>(string)s!));
        var limits=c["limits"]!.AsArray().Select(x=>new SpendLimit((string)x!["currency"]!,(int)x["decimals"]!,
            (long?)x["perOperation"],(long?)x["perWindow"]));
        var budget=new SpendBudget(store,limits);
        var gate=(bool?)c["approvals"]==true?new ApprovalGate(store,new(Url:id=>Site+"/consent/"+id)):null;
        var policy=c["rule"] is JsonObject rule?
            new ToolPolicy([new PolicyRule(Enum.Parse<PolicyEffect>((string)rule["effect"]!,true),(string?)rule["tool"],MaxUses:(int?)rule["maxUses"])]):null;
        var engine=new PaymentsEngine(store,[method]){Budget=budget,Approvals=gate,Policy=policy};
        var g=new AgentGateway(new("Merchant",Site,BasePath:"/api",Verify:(k,_)=>ValueTask.FromResult(k is "alice" or "bob" or "buyer" or "viewer"?PaymentUser(k):null)));
        new PaymentsSurface(engine,"Café 🥐",new CatalogPrice(new Dictionary<string,Money>{{"茶",new Money(125,new MoneyFormat("USD",2))}},"v7")).Mount(g);
        string? approval=null,id=null;
        List<object?> steps=[];
        foreach(var s in c["steps"]!.AsArray().Select(x=>x!.AsObject()))
        {
            switch((string?)s["action"])
            {
                case "pay":
                    var r=await engine.PayAsync(PaymentUser((string)s["caller"]!),s["input"]!.AsObject());
                    id=(string?)r["operationId"]??(string?)r["receipt"]?["operationId"]??id;
                    approval=(string?)r["approvalId"]??approval;
                    steps.Add(r);break;
                case "reconcile":
                    steps.Add(await engine.ReconcileAsync((string?)s["id"]??id!));break;
                case "decide":
                    steps.Add((string?)(await gate!.DecideAsync(approval!,(string)s["decision"]!,PaymentUser("reviewer")))?["status"]);break;
                case "http":
                    var res=JsonSerializer.SerializeToNode(await Exchange(g,s))!;
                    steps.Add(new{status=(int)res["status"]!,body=JsonNode.Parse((string)res["body"]!)});break;
            }
        }
        return new{steps,total=await budget.WindowTotalAsync("USD"),captures=method.Captures,
            dispatches=method.Dispatches.Select(x=>new{idempotencyKey=x.IdempotencyKey,amount=x.Amount.ToJson()})};
    }
}
