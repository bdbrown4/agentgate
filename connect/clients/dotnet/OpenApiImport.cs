using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private async Task<object> ImportApi(JsonObject c)
    {
        var options = new OpenApiOptions(
            BaseUrl:(string)c["endpoint"]!, Filter:op=>op.OperationId!="omit",
            Name:(bool?)c["rename"]==true ? op=>"new!"+(op.OperationId??"daily") : null,
            Headers:_=>new Dictionary<string,string>{{"X-Host-Code","host"}},
            UpstreamAuth:_=>ValueTask.FromResult("Bearer service-test"),
            IncludeSensitiveHeaders:(bool?)c["sensitive"]==true, Public:_=>(bool?)c["implicit"]!=true,
            Scopes:op=>op.OperationId is "create" or "private" ? ["api"] : [],
            RequireApproval:op=>op.Method=="delete");
        var gateway = new AgentGateway(new("Import", Site, Approvals:new ApprovalGate(store),
            Keys:[new("agent-key",Scopes:["api"])]));
        try
        {
            var tools = (bool?)c["raw"]==true
                ? OpenApi.Import(c["doc"]!.ToJsonString(), raw=>JsonNode.Parse(raw)!.AsObject(), options)
                : OpenApi.Import(c["doc"]!.AsObject(), options);
            foreach (var tool in tools) gateway.Tool(tool);
        }
        catch (ArgumentException) { return new { invalid = true }; }
        return await Exchange(gateway,c);
    }
}
