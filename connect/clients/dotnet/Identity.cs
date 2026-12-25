using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private static async Task<object> Identity(JsonObject c)
    {
        var audience = c["audience"]!.AsArray().Select(a=>(string)a!).ToArray();
        var issuer = (string)c["issuer"]!;
        Func<string,CancellationToken,ValueTask<Principal?>> verify = (string?)c["endpoint"] is string url
          ? new IntrospectionAuthenticator(new(url,(string?)c["clientId"] ?? "app",(string?)c["clientSecret"] ?? "secret",
              Audience:audience, Namespace:(string?)c["namespace"])).VerifyAsync
          : new JwtAuthenticator(new(issuer,Audience:audience,Jwks:c["jwks"]?.AsObject(),JwksUri:(string?)c["jwksUri"],
              AllowAnyAudience:(bool?)c["allowAnyAudience"]==true, Algorithms:c["algorithms"]?.AsArray().Select(s=>(string)s!).ToArray(),
              ScopesClaim:(string?)c["scopesClaim"], NameClaim:(string?)c["nameClaim"],
              ClockToleranceSeconds:(int?)c["clockToleranceSeconds"]??0, JwksTimeoutMs:(int?)c["jwksTimeoutMs"]??5000,
              JwksMaxBytes:(int?)c["jwksMaxBytes"]??1048576)).VerifyAsync;
        async Task<object?> Check(JsonNode? token)
        {
            Principal? identity;
            try { identity = await verify((string)token!,default); }
            catch (IdentityProviderUnavailableException) { return new {error="temporarily_unavailable",status=503}; }
            return identity==null?null:new {id=identity.Id,name=identity.Name,scopes=identity.Scopes,anonymous=identity.Anonymous};
        }
        var tokens=c["tokens"]!.AsArray();
        if ((bool?)c["parallel"]==true) return await Task.WhenAll(tokens.Select(Check));
        var results=new List<object?>();
        foreach(var token in tokens) results.Add(await Check(token));
        return results;
    }
}
