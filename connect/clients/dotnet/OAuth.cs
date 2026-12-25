using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private async Task<object?> OAuth(JsonObject c)
    {
        const string subject = "user & <A> 🥞";
        var mode = (string?)c["consent"];
        var auth = new OAuthServer(new(Store: store, CodeTtlMs:(long?)c["codeMs"] ?? 300000,
            AccessTokenTtlMs: (long?)c["accessMs"] ?? 3600000, RefreshTokenTtlMs:(long?)c["refreshMs"] ?? 2592000000,
            RefreshFamilyTtlMs: (long?)c["familyMs"], AllowWildcardScope:(bool?)c["wildcard"] == true,
            AllowClientMetadataDocuments: (bool?)c["cimd"] == true, ClientMetadataHosts: ["app.example"],
            FetchMetadata: (url,_) => (bool?)c["metadataOffline"] == true
                ? ValueTask.FromException<JsonObject?>(new TimeoutException("Fixture unavailable"))
                : ValueTask.FromResult<JsonObject?>(new JsonObject {
                ["client_id"]=url, ["redirect_uris"]=new JsonArray("https://app.example/return") }),
            OnAuthorize: mode == null ? null : (_,_) => ValueTask.FromResult<OAuthDecision>(mode switch {
                "deny" => new(), "login" => new(Response: h=>{h.Response.StatusCode=403;return h.Response.WriteAsync("Login requested");}),
                "once" => new(true,Scopes:["quote"]), _ => new(true,subject,["quote"])
            }),
            OnRefresh: mode == null ? null : (grant,_)=>ValueTask.FromResult(mode=="user" && grant.Subject==subject)));
        GatewayKey[] keys = [new("alice", Scopes:["quote","stock"]),new("bob", Scopes:["quote"]),new("all",Scopes:["*"])];
        var external = (bool?)c["external"] == true;
        var gateway = new AgentGateway(new("OAuth test",Site,BasePath:"/api",Required:true,
            Keys: keys.Where(k=>k.Key!=(string?)c["removed"]).ToArray(),
            Audience:c["resources"]?.AsArray().Select(x=>(string)x!).ToArray() ?? [Site+"/api/mcp",Site+"/api/a2a"],
            OAuth:external ? null : auth, AuthorizationServers:external ? ["https://id.example"] : null));
        if (c["verify"] != null)
        {
            var p = await auth.VerifyAsync((string)c["verify"]!);
            return p == null ? null : new { id=p.Id,name=p.Name,scopes=p.Scopes,anonymous=p.Anonymous };
        }
        return await Exchange(gateway,c);
    }
}
