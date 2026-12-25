using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Plugins(JsonObject c)
    {
        List<JsonObject> events=[];
        var g=new AgentGateway(new("Plugins",Site,Keys:[new("trusted",Scopes:["read"])], OnEvent:events.Add));
        var prefix=(string)c["prefix"]!;
        var key=(prefix==""?"":prefix+"__")+"list";
        var t=g.Provider();
        async Task<object[]> Replies()
        {
            List<object> results=[];
            foreach (var item in c["requests"]!.AsArray()) results.Add(await Exchange(g,item!.AsObject()));
            return results.ToArray();
        }
        void Add(string name,bool scoped=false,bool more=false,bool implicitPolicy=false)
        {
            g.Use(name,api=>{
                GatewayHandler handler=(_,_)=>ValueTask.FromResult(new JsonObject { ["content"]=new JsonArray(new JsonObject{
                    ["type"]="text", ["text"]=scoped?"new":"old"}) });
                api.Tool(new("list","",new JsonObject{["type"]="object"},handler,Public:!scoped&&!implicitPolicy,Scopes:scoped?["read"]:[]));
                if (!more) return;
                api.Resource("shop://menu","Menu",handler);
                api.Prompt("browse",handler);
                api.Skill(new JsonObject{["id"]="suggest",["name"]="Suggest",["description"]="Suggest an item."});
            }, prefix);
        }
        var before=await Replies();
        List<long> revisions=[t.Revision];
        bool duplicate=false, blocked=false;
        Add("catalog",more:true);
        try { Add("conflict"); }
        catch (RegistryConflictException e) { duplicate=e.ExistingOwner=="catalog" && e.NewOwner=="conflict"; }
        var open=await Replies();
        var owners=new List<string?>();
        foreach(var (kind,field) in new[]{("tools","name"),("resources","uri"),("prompts","name"),("skills","id")})
        {
            var p=g.Provider(kind);
            owners.Add(p.OwnerOf((string)p.List()[0][field]!));
        }
        revisions.Add(t.Revision);
        var removed=g.Unregister("tools",key);
        var missing=g.Unregister("tools",key);
        try { Add("unclassified",implicitPolicy:true); }
        catch (ArgumentException) { blocked=true; }
        var deleted=await Replies();
        revisions.Add(t.Revision);
        Add("private",scoped:true);
        t.Get(key)!["scopes"]!.AsArray().Clear();
        var scoped=await Replies();
        revisions.Add(t.Revision);
        return new {before,revisions,owners,removed,missing,duplicate,blocked,open,deleted,scoped,events};
    }
}
