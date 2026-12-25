using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private async Task<object> Tasks(JsonObject c)
    {
        if ((string?)c["action"]=="reply")
        {
            var accepted = c["modes"]?.AsArray().Select(x=>(string)x!).ToArray();
            var m = A2AReply.Modes(accepted);
            return new { modes=new { text=m.Text,data=m.Data,supported=m.Supported },parts=A2AReply.Parts(c["value"]!,accepted) };
        }
        if ((string?)c["action"]=="evict")
        {
            var mem = new MemoryTaskStore(2);
            foreach(var id in "abac") await mem.SetAsync(new JsonObject{["id"]=id.ToString()},default);
            var retained = new List<bool>();
            foreach(var id in "abc") retained.Add(await mem.GetAsync(id.ToString(),default) != null);
            return retained;
        }
        var tasks = new StateTaskStore(store, c["ttlMs"]==null ? null : TimeSpan.FromMilliseconds((int)c["ttlMs"]!));
        var scopes = c["scopes"]?.AsArray().Select(x=>(string)x!).ToArray() ?? [];
        var g = new AgentGateway(new("A2A test",Site, Required:(bool?)c["allowAnonymous"]!=true,
            Keys:[new("alice", Scopes:["talk"]),new("bob")],
            A2A:new(Store:tasks,Scopes:scopes,OnMessage:(_,_)=>ValueTask.FromResult(c["event"]!.DeepClone().AsObject()))));
        return await Exchange(g,c);
    }
}
