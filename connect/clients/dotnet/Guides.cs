using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private object Guides(JsonObject c)
    {
        var guides=c["guides"]!;
        string[] off=c["off"]!.AsArray().Select(x=>(string)x!).ToArray();
        var g=new AgentGateway(new((string)c["name"]!,Site,(string)c["description"]!,(string)c["basePath"]!,
            Required:(bool)c["required"]!,Keys:[new("test",Scopes:["admin"])],Approvals:new ApprovalGate(store),Disabled:off,
            Guides:new((bool)guides["agents"]!,(bool)guides["agentsMarkdown"]!,(bool)guides["llmsTxt"]!,
                Facts:guides["facts"]?.AsArray().ToDictionary(f=>(string)f!["title"]!,f=>(string)f!["body"]!))));
        foreach (var t in c["tools"]!.AsArray().OfType<JsonObject>())
            g.Tool(new((string)t["name"]!, (string)t["description"]!, new JsonObject{["type"]="object"},(_,_)=>throw new InvalidOperationException(),
                Public:(bool?)t["public"]==true,Scopes:t["scopes"]?.AsArray().Select(x=>(string)x!).ToArray(),
                Title:(string?)t["title"],Annotations:t["annotations"]?.AsObject(),RequiresApproval:(bool?)t["requiresApproval"]==true));
        var d=g.BuildPublicDescription(c["extraFacts"]!.AsArray().Select(f=>new PublicGuideFact((string)f!["title"]!,(string)f["body"]!)));
        var m=c["minimal"]!;
        return new {description=d,visible=g.Visible("tools").Select(t=>(string)t!["name"]!),page=AgentGateway.RenderAgentsPage(d),
            markdown=AgentGateway.RenderAgentsMarkdown(d),guide=AgentGateway.RenderLlmsTxtGuide(d),
            hosted=off.Contains("llmsTxt")?null:g.AgentsMarkdown(true),
            minimal=AgentGateway.RenderLlmsTxt((string)m["name"]!,(string?)m["description"],
                m["links"]?.AsArray().Select(l=>new GuideLink((string)l!["title"]!,(string)l["url"]!,(string?)l["note"])))};
    }
}
