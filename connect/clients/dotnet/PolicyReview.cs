using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private object? PolicyReview(JsonObject c)
    {
        if ((string?)c["action"] == "read")
        {
            try { return c.ContainsKey("next") ? Governance.Compare(c["report"],c["next"]) : Governance.Summary(c["report"]); }
            catch(FormatException){return null;}
        }
        var labels=c["labels"]!;
        var release=(string)labels["release"]!;
        var target=(string)labels["deployment"]!;
        var decl=labels["declarations"]!.AsArray();
        var mode=(string)c["mode"]!;
        if (mode=="empty") return new AgentGateway(new("Policy",Site)).BuildGovernanceReport(target,release,decl);
        var counter=new GovernanceCounter();
        foreach (var kind in new[]{"request","tool_call","approval","a2a_message","tool_call","unrelated"})
            counter.OnEvent(new JsonObject{["type"]=kind,["agent"]="do-not-log-this"});
        var gate=new ApprovalGate(store,new ApprovalOptions(
            Require:mode=="all"?["*"]:mode=="dynamic"?[]:["reserve"],
            Required:mode=="dynamic"?(_,_)=>throw new InvalidOperationException():null,
            TtlMs:45000,SeparateRequester:true));
        GatewayHandler stop=(_,_)=>throw new InvalidOperationException();
        var g=new AgentGateway(new("Policy",Site,AllowImplicitPolicy:mode=="legacy",Origins:["*","https://reader.example","https://buyer.example"],
            AllowedHosts:["mirror.example","proxy.example:8443"], AllowPrivateNetwork:true, Required:true,Keys:[new("do-not-log-this")],
            OnEvent:counter.OnEvent, Approvals:gate,A2A:new(Scopes:["tasks"]),RateLimit:new RateLimiter(20,30000,store,true),
            BeforeToolCall:(_,_)=>throw new InvalidOperationException(),AfterToolCall:(_,_,_)=>throw new InvalidOperationException()));
        g.Use("shop",api=>{
            JsonObject input=new(){["type"]="object"};
            api.Tool(new("reserve","",input,stop,Scopes:["shop:write","do-not-log-this secret"],Title:"do-not-log-this 🍞"));
            api.Tool(new("quote","",input,stop,Public:true,Annotations:new(){["readOnlyHint"]=true,["title"]="Price"}));
            api.Tool(new("mail","",input,stop,Public:true,RequiresApproval:true));
            if(mode=="legacy")api.Tool(new("old","",input,stop));
            api.Resource("doc://do-not-log-this","Manual",stop,scopes:["docs"]);
            api.Prompt("browse",stop);
            api.Skill(new JsonObject{["id"]="suggest",["name"]="Suggest",["description"]="Suggest an item."});
        });
        return g.BuildGovernanceReport(target,release,decl,counter.Snapshot());
    }
}
