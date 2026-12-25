using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    public static async Task IdentityChecks()
    {
        await IntrospectionChecks();
        await SigningKeyChecks();
        await OAuthChecks();
        Console.WriteLine("PASS OAuth grant recovery, namespaced introspection, JWT signatures and transient key outages.");
    }

    private static string Base64Url(byte[] bytes) => WebEncoders.Base64UrlEncode(bytes);
    private static string HashUtf8(string text) => Base64Url(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    private static async Task IntrospectionChecks()
    {
        var response = new JsonObject { ["active"] = true, ["aud"] = "local", ["client_id"] = "app" };
        var status = 200;
        await using var peer = new LocalHttp(_ => new LocalHttp.Reply(Encoding.UTF8.GetBytes(response.ToJsonString()), Status: status));
        var endpoint = peer.Url + "/identity";
        var config = new IntrospectionOptions(endpoint, "test:local ~*", "example:+%&é", Audience: ["local"]);
        var provider = new IntrospectionAuthenticator(config);
        async Task<string?> Id(IntrospectionAuthenticator source) => (await source.VerifyAsync("test"))?.Id;
        var ns = HashUtf8(endpoint);
        Require(await Id(provider) == $"introspect-client:{ns}:app", "Client-only token");
        var auth = peer.Requests.First().Headers["Authorization"];
        Require(auth == "Basic " + Convert.ToBase64String(
            "test%3Alocal+%7E*:example%3A%2B%25%26%C3%A9"u8), "Basic credentials encoded as form fields");
        response["username"] = "alice";
        Require(await Id(provider) == $"introspect-username:{ns}:alice", "Username was folded into client identity");
        response["username"] = "sam";
        Require(await Id(provider) == $"introspect-username:{ns}:sam", "Second end user shares identity");
        response["sub"] = "member";
        Require(await Id(provider) == $"introspect-user:{ns}:member", "Subject lost priority");
        Require(await Id(new(config with { Endpoint = peer.Url + "/second" })) != await Id(provider),
            "Independent providers shared a user");
        var explicitProvider = new IntrospectionAuthenticator(config with { Namespace = "primary" });
        Require(await Id(explicitProvider) == $"introspect-user:{HashUtf8("primary")}:member", "Explicit namespace");
        response["sub"] = null;
        Require(await Id(provider) == null, "Malformed subject fell back to a different principal");
        response.Remove("sub");
        response["username"] = " ";
        Require(await Id(provider) == null, "Empty username became a client principal");
        var gateway = new AgentGateway(new("Introspection", Site, Required: true,
            Authenticators: [provider.AuthenticateAsync]));
        foreach (var code in new[] { 401, 429, 502 })
        {
            status = code;
            var request = Context();
            request.Request.Headers.Authorization = "Bearer test";
            await gateway.HandleAsync(request);
            Require(request.Response.StatusCode == (code == 401 ? 401 : 503), "Introspection response classification");
        }
    }

    private static async Task SigningKeyChecks()
    {
        using var expected = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        using var unrelated = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var point = expected.ExportParameters(false).Q;
        var key = new JsonObject
        {
            ["kid"] = "a", ["kty"] = "EC", ["crv"] = "P-256", ["alg"] = "ES256",
            ["x"] = Base64Url(point.X!), ["y"] = Base64Url(point.Y!)
        };
        var published = new JsonObject { ["keys"] = new JsonArray(key) };
        var down = false;
        await using var provider = new LocalHttp(_ => down
            ? new LocalHttp.Reply([], Status: 503) : LocalHttp.Reply.Json(published.ToJsonString()));
        var config = new JwtOptions("test", ["local"], JwksUri: provider.Url + "/keys");
        string Issue(ECDsa signer, string kid = "a")
        {
            var header = new JsonObject { ["alg"] = "ES256", ["kid"] = kid };
            var claims = new JsonObject
            {
                ["aud"] = "local", ["iss"] = "test", ["sub"] = "alice",
                ["exp"] = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeSeconds()
            };
            var unsigned = Base64Url(Encoding.UTF8.GetBytes(header.ToJsonString())) + "." +
                Base64Url(Encoding.UTF8.GetBytes(claims.ToJsonString()));
            return unsigned + "." + Base64Url(signer.SignData(Encoding.ASCII.GetBytes(unsigned), HashAlgorithmName.SHA256));
        }
        var token = Issue(expected);
        var good = new JwtAuthenticator(config);
        Require(await good.VerifyAsync(token) is { Id: "jwt:test#alice" }, "Valid JWT refused");
        Require(await good.VerifyAsync(Issue(unrelated)) == null, "Wrong signature accepted");
        down = true;
        Require(await good.VerifyAsync(Issue(expected, "b")) == null && await good.VerifyAsync(token) != null,
            "Early refresh failure discarded unexpired keys");
        var cold = new JwtAuthenticator(config);
        var gateway = new AgentGateway(new("JWT", Site, Required: true,
            Authenticators: [cold.AuthenticateAsync], RateLimit: new RateLimiter(1)));
        var prior = provider.Requests.Count;
        for (int i = 0; i < 2; i++)
        {
            var request = Context();
            request.Request.Headers.Authorization = "Bearer " + token;
            await gateway.HandleAsync(request);
            Require(request.Response.StatusCode == 503 && request.Response.Headers.RetryAfter == "1" &&
                !request.Response.Headers.ContainsKey("WWW-Authenticate") && !Raw(request).Contains(token),
                "Provider outage treated as an invalid credential");
        }
        Require(provider.Requests.Count == prior + 1, "Provider outage caused repeated fetches");
    }

    private static async Task OAuthChecks()
    {
        var configured = new OAuthServer();
        _ = new AgentGateway(new("Identity", "https://SHOP.example:443/", BasePath: "/api/", OAuth: configured));
        Require(configured.Issuer == "https://SHOP.example:443/api", "Issuer lost explicit case or port");

        const string app = "https://app.example/client.json";
        const string callback = "https://café.example/return?flag&x=1&X=%2f&x=%20&text=ü";
        const string resource = Site + "/mcp";
        var down = false;
        using var store = new ProbeStore();
        var issuer = new OAuthServer(new(Store: store, AllowClientMetadataDocuments: true, ClientMetadataHosts: ["app.example"],
            FetchMetadata: (_, _) => ValueTask.FromResult<JsonObject?>(down ? null : new JsonObject
            {
                ["client_id"] = app, ["redirect_uris"] = new JsonArray(callback)
            }),
            OnAuthorize: (_, _) => ValueTask.FromResult(new OAuthDecision(true, "alice")),
            OnRefresh: (_, _) => ValueTask.FromResult(true)));
        var gateway = new AgentGateway(new("OAuth", Site, OAuth: issuer, Audience: [resource, Site + "/a2a"],
            Keys: [new("test", Scopes: ["read"])]));
        var registered = new JsonObject { ["redirect_uris"] = new JsonArray(callback) };
        foreach (var invalid in new[]
        {
            """{"redirect_uris":["https://app.example/\ud800"]}""",
            """{"client_name":"\ud800","redirect_uris":["https://app.example/"]}""",
            """{"client_name":123,"redirect_uris":["https://app.example/"]}""",
            """{"redirect_uris":[42,"https://app.example/"]}""",
            registered.ToJsonString() + new string(' ', 65536),
            new JsonObject { ["client_name"] = new string('a', 201), ["redirect_uris"] = new JsonArray(callback) }.ToJsonString()
        })
        {
            var rejected = Context("/oauth/register", invalid);
            await gateway.HandleAsync(rejected);
            Require(rejected.Response.StatusCode == 400, "Invalid client metadata accepted or crashed");
        }
        Require((await store.ListAsync()).Length == 0, "Bad registration occupied a slot");
        var valid = Context("/oauth/register", registered.ToJsonString());
        await gateway.HandleAsync(valid);
        Require(valid.Response.StatusCode == 201, "Valid client rejected");
        var otherClient = (string)Json(valid)["client_id"]!;
        var verifier = new string('z', 43);
        var authorize = Context("/oauth/authorize");
        authorize.Request.QueryString = QueryString.Create(new Dictionary<string, string?>
        {
            ["response_type"] = "code", ["client_id"] = app, ["redirect_uri"] = callback, ["state"] = "demo",
            ["resource"] = resource, ["code_challenge_method"] = "S256", ["code_challenge"] = HashUtf8(verifier)
        });
        await gateway.HandleAsync(authorize);
        var location = authorize.Response.Headers.Location.ToString();
        Require(authorize.Response.StatusCode == 302 &&
            location.StartsWith("https://xn--caf-dma.example/return?flag&x=1&X=%2f&x=%20&text=%C3%BC&code=") &&
            location.EndsWith("&state=demo"), "Callback modified original query parameters");
        var code = QueryHelpers.ParseQuery(new Uri(location).Query)["code"].Single()!;
        async Task<HttpContext> Exchange(Dictionary<string, string> fields)
        {
            using var encoded = new FormUrlEncodedContent(fields);
            var context = Context("/oauth/token", await encoded.ReadAsStringAsync());
            context.Request.ContentType = "application/x-www-form-urlencoded";
            await gateway.HandleAsync(context);
            return context;
        }
        var grant = await Exchange(new()
        {
            ["grant_type"] = "authorization_code", ["client_id"] = app, ["code_verifier"] = verifier,
            ["code"] = code, ["redirect_uri"] = callback
        });
        Require(grant.Response.StatusCode == 200, "Exchange failed");
        var refresh = (string)Json(grant)["refresh_token"]!;
        var access = (string)Json(grant)["access_token"]!;
        Task<HttpContext> Refresh(string clientId = app, string target = resource) => Exchange(new()
        {
            ["grant_type"] = "refresh_token", ["refresh_token"] = refresh, ["client_id"] = clientId, ["resource"] = target
        });
        Require((string?)Json(await Refresh(otherClient))["error"] == "invalid_grant", "Foreign client refresh");
        Require((string?)Json(await Refresh(target: Site + "/a2a"))["error"] == "invalid_target", "Extra resource refresh");
        var metadata = (await store.ListAsync()).Single(k => k.Contains(":metadata:") && !k.EndsWith(":used"));
        await store.DeleteAsync(metadata);
        down = true;
        var outage = await Refresh();
        Require(outage.Response.StatusCode == 503 && (string?)Json(outage)["error"] == "temporarily_unavailable"
            && await issuer.VerifyAsync(access) != null, "Metadata outage revoked access");
        down = false;
        var renewed = await Refresh();
        Require(renewed.Response.StatusCode == 200, "Corrected refresh ticket was consumed");
        Require((string?)Json(await Refresh())["error"] == "invalid_grant" && await issuer.VerifyAsync(access) == null &&
            await issuer.VerifyAsync((string)Json(renewed)["access_token"]!) == null, "Refresh reuse kept grant active");
    }
}
