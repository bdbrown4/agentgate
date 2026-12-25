using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Lifecycle(JsonObject c)
    {
        var trace = new JsonArray();
        var action = (string)c["action"]!;
        var hidden = (bool)c["hidden"]!;
        AgentGateway g = null!;
        void Record(string stage, JsonNode? value) => trace.Add(new JsonArray(stage, value?.DeepClone()));
        ValueTask<JsonObject> Parse(JsonObject args, CancellationToken token)
        {
            Record("parse", args);
            if (action == "reject") throw new InputIssue("qty: invalid");
            if (action == "fault") throw new InvalidOperationException("private diagnostic");
            if (action == "retire") g.Unregister("tools","fold");
            return ValueTask.FromResult(new JsonObject { ["count"] = int.Parse((string)args["qty"]!) });
        }
        string? Validate(JsonObject schema, JsonNode? value, bool output)
        {
            Record("validate",schema);
            return (string?)c["custom"] == "reject" ? "declined" : GatewaySchema.Validate(schema, value, output);
        }
        ValueTask<JsonObject?> Before(JsonObject args, CallContext call)
        {
            Record("before",args);
            if (action == "block") throw new InvalidOperationException("private diagnostic");
            if (action == "remove") g.Unregister("tools","fold");
            return ValueTask.FromResult(action == "early" ? c["reply"]!.AsObject() : null);
        }
        ValueTask<JsonObject?> After(JsonObject args, CallContext call, JsonObject reply)
        {
            Record("after",args);
            if (action == "error") throw new InvalidOperationException("private diagnostic");
            return ValueTask.FromResult(action == "replace" ? c["replacement"]!.AsObject() : null);
        }
        ValueTask<JsonObject> Run(JsonObject args, CallContext call)
        {
            Record("run",new JsonObject{["args"]=args.DeepClone(), ["mark"]=call.Meta?["mark"]?.DeepClone()});
            if (action == "fail") throw new InvalidOperationException("private diagnostic");
            return ValueTask.FromResult(c["reply"]!.AsObject());
        }
        g = new AgentGateway(new("Tools",Site,Keys:[new("trusted",Scopes:["read"])], BeforeToolCall:Before, AfterToolCall:After,
            Validator:c["custom"]?.GetValueKind()==System.Text.Json.JsonValueKind.String ? Validate : null));
        try
        {
            g.Tool(new("fold","Price it.",c["input"]!.AsObject(),Run,Public:!hidden,Scopes:hidden?["read"]:[],
                OutputSchema:c["schema"]!.AsObject(), ParseInput:(bool)c["parser"]! ? Parse : null));
        }
        catch (ArgumentException) { return new {declared=false}; }
        return new {declared=true, response=await Exchange(g,c["request"]!.AsObject()), trace};
    }
}
