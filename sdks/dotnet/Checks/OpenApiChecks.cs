using AgentGate.Connect;
using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static byte[] Gzip(byte[] payload)
    {
        using var stream = new MemoryStream();
        using (var gzip = new GZipStream(stream, CompressionLevel.Fastest, true)) gzip.Write(payload);
        return stream.ToArray();
    }

    private static JsonObject ParseObject(string json) => JsonNode.Parse(json)!.AsObject();

    public static async Task OpenApiChecks()
    {
        await using var peer = new LocalHttp(req => req.Path switch
        {
            "/drop" => null,
            "/compressed" => new(Gzip(Encoding.UTF8.GetBytes("Résumé")), "text/plain; charset=utf8",
                Headers: "Content-Encoding: gzip\r\n"),
            "/unknown" => new(Encoding.UTF8.GetBytes("Zürich"), "text/plain; charset=unknown-label"),
            "/western" => new([0x80], "text/plain; charset=windows-1252"),
            _ => new(Encoding.UTF8.GetBytes("""{"ok":true}"""), "application/json;")
        });
        var document = ParseObject("""
            {"openapi":"3.1.0","components":{
              "parameters":{"id value":{"name":"id","in":"path","schema":{"type":"integer"}}},
              "requestBodies":{"text":{"required":true,"content":{"application/merge-patch+json":{"schema":{"type":"string"}}}}},
              "schemas":{"bound":{"maximum":12},"positive":true,"deny":false}},
             "paths":{
                "/drop":{"post":{"operationId":"drop"}},
                "/compressed":{"get":{"operationId":"compressed"}},
                "/western":{"get":{"operationId":"western"}},
                "/unknown":{"get":{"operationId":"unknown"}},
                "/create":{"post":{"operationId":"create","requestBody":{"$ref":"#/components/requestBodies/text"}}},
                "/get/{id}":{"get":{"operationId":"fetch","parameters":[
                    {"$ref":"#/components/parameters/id%20value"},
                    {"name":"If-Match","in":"header","schema":{"type":"integer"}},
                    {"name":"Host","in":"header"},{"name":"Connection","in":"header"},
                    {"name":"other","in":"query","schema":{"$ref":"#/components/schemas/positive"}},
                    {"name":"never","in":"query","schema":{"$ref":"#/components/schemas/deny"}}]}},
                "/bound":{"post":{"operationId":"check","requestBody":{"content":{"application/json":{"schema":{
                    "type":"object","properties":{"id":{"type":"integer","readOnly":true},
                    "amount":{"$ref":"#/components/schemas/bound","maximum":30}},"required":["id","amount"]
                }}}}}}
             }}
            """);
        var gateway = new AgentGateway(new("Test", Site, ExposeErrors: true));
        var tools = OpenApi.Import(document, new(BaseUrl: peer.Url, Public: _ => true,
            UpstreamAuth: _ => ValueTask.FromResult("name:key=abc"),
            Headers: _ => new Dictionary<string,string> { ["Content-Language"] = "en" }));
        foreach (var tool in tools) gateway.Tool(tool);
        async Task<JsonNode> Invoke(string name, string args = "{}")
        {
            var c = Tool(name, arguments: ParseObject(args));
            await gateway.HandleAsync(c);
            return Json(c);
        }
        using var activity = new Activity("caller").SetIdFormat(ActivityIdFormat.W3C).Start();
        activity.AddBaggage("scope", "private");
        activity.TraceStateString = "test=private";
        var dropped = await Invoke("drop");
        Require((bool?)dropped["result"]?["isError"] == true &&
            peer.Requests.Count(r => r.Path == "/drop") == 1, "Unexpected mutation count " + peer.Requests.Count + " outcome " + dropped);
        foreach (var (name, expected) in new[] { ("compressed", "Résumé"), ("western", "€"), ("unknown", "Zürich") })
        {
            var result = await Invoke(name);
            Require((string?)result["result"]?["content"]?[0]?["text"] == expected, "Lost response encoding: " + name);
        }
        _ = await Invoke("create", """{"body":"{\"field\":1}"}""");
        var created = peer.Requests.Last();
        Require(created.Path == "/create" && (string?)JsonNode.Parse(created.Body) == """{"field":1}""" &&
            created.Headers["Content-Type"].StartsWith("application/merge-patch+json"), "Sent string as raw JSON");
        var fetch = tools.Single(x => x.Name == "fetch").InputSchema;
        Require(fetch["properties"]!["Host"] == null && fetch["properties"]!["Connection"] == null &&
            GatewaySchema.Validate(fetch, ParseObject("""{"id":3,"never":true}""")) != null, "Hop headers or false schema");
        _ = await Invoke("fetch", """{"id":123456789012345678,"If-Match":3,"other":"yes","Host":"invalid.test"}""");
        var fetched = peer.Requests.Last();
        Require(fetched.Path == "/get/123456789012345678?other=yes" && fetched.Headers["If-Match"] == "3" &&
            fetched.Headers["Authorization"] == "name:key=abc" && fetched.Headers["Content-Language"] == "en" &&
            fetched.Headers["Host"] == new Uri(peer.Url).Authority && fetched.Headers.ContainsKey("User-Agent"),
            "OpenAPI altered request identity, auth or Content-*");
        Require(peer.Requests.All(r => !r.Headers.Keys.Any(k =>
            k.ToLowerInvariant() is "tracestate" or "traceparent" or "baggage" or "correlation-context")),
            "Propagated ambient tracing metadata");
        var schema = tools.Single(x => x.Name == "check").InputSchema;
        Require(schema["properties"]?["body"]?["properties"]?["id"] == null &&
            GatewaySchema.Validate(schema, ParseObject("""{"body":{"amount":12,"extra":"allowed"}}""")) == null &&
            GatewaySchema.Validate(schema, ParseObject("""{"body":{"amount":12,"id":null}}""")) != null &&
            GatewaySchema.Validate(schema, ParseObject("""{"body":{"amount":15}}""")) != null,
            "Read-only field or reference sibling lost");
        int before = peer.Requests.Count;
        _ = await Invoke("check", """{"body":{"amount":12,"id":42}}""");
        Require(peer.Requests.Count == before, "Forwarded a caller-supplied readOnly field");

        var nested = ParseObject("""
            {"openapi":"3.1.0","components":{"schemas":{
              "row":{"type":"object","properties":{"id":{"readOnly":true},"name":{"type":"string"}}}
            }},"paths":{"/items":{"post":{"requestBody":{"content":{"application/json":{
              "schema":{"type":"array","items":{"$ref":"#/components/schemas/row","required":["id","name"]}}
            }}}}}}}
            """);
        int credentials = 0;
        var submit = OpenApi.Import(nested, new(BaseUrl: peer.Url, Public: _ => true,
            UpstreamAuth: _ => { credentials++; return ValueTask.FromResult("internal"); })).Single();
        var valid = ParseObject("""{"body":[{"name":"slice"}]}""");
        var invalid = ParseObject("""{"body":[{"name":"slice","id":null}]}""");
        Require(GatewaySchema.Validate(submit.InputSchema, valid) == null &&
            GatewaySchema.Validate(submit.InputSchema, invalid) != null, "Sibling required lost server-owned name");
        var context = new CallContext(gateway, Context(), new Principal("staff", "staff", []), null, CancellationToken.None);
        try
        {
            await submit.Handler(invalid, context);
            throw new Exception("Direct handler forwarded a read-only field");
        }
        catch (ArgumentException e) when (e.Message.Contains("read-only")) { }
        Require(credentials == 0 && peer.Requests.Count == before, "Accessed upstream before checking server-owned fields");
        _ = await submit.Handler(valid, context);
        Require(credentials == 1 && peer.Requests.Last().Path == "/items", "Valid nested request not sent");

        foreach (var op in new[]
        {
            """{"parameters":[{"name":"foo","in":"formData"}]}""",
            """{"parameters":[{"$ref":"#/missing"}]}""",
            """{"parameters":[{"name":"extra","in":"query","schema":{"allOf":[{"type":"object"}]}}]}""",
            """{"requestBody":{"content":{"application/+json":{"schema":{}}}}}""",
            """{"requestBody":{"$ref":"#/missing"}}""",
            """{"requestBody":{"content":{"multipart/form-data":{"schema":{}}}}}""",
            """{"requestBody":{"content":{"text/plain":{}}}}"""
        })
        {
            var unsupported = ParseObject("""{"openapi":"3.1.0","paths":{"/":{"post":{}}}}""");
            unsupported["paths"]!["/"]!["post"] = ParseObject(op);
            try { _ = OpenApi.Import(unsupported, new()); throw new Exception("Invalid declaration accepted: " + op); }
            catch (ArgumentException) { }
        }
        try { _ = OpenApi.Import(new JsonObject { ["swagger"] = "2.0" }, new()); throw new Exception("Accepted Swagger"); }
        catch (ArgumentException) { }

        await ConnectHttpChecks(peer);
        SchemaChecks();
        Console.WriteLine("PASS OpenAPI body, references, exact IDs, headers, gzip, auth isolation and single-send behavior.");
    }

    private static async Task ConnectHttpChecks(LocalHttp peer)
    {
        var dir = Directory.CreateTempSubdirectory("agentgate-local-");
        string plan = Path.Combine(dir.FullName, "plan.json");
        string api = Path.Combine(dir.FullName, "openapi.json");
        try
        {
            File.WriteAllText(plan, """
                {"version":1,"site":{"name":"Local","url":"http://localhost"},"openapi":[
                    {"namespace":"test","url":"URL","allowLoopback":true,"document":"openapi.json",
                     "operations":{"drop":{"public":true},"ok":{"public":true}}}]}
                """.Replace("URL", peer.Url));
            File.WriteAllText(api, """
                {"openapi":"3.1.0","paths":{"/drop":{"post":{"operationId":"drop"}},"/ok":{"post":{"operationId":"ok"}}}}
                """);
            var system = await new ConnectPlan(plan).CreateGatewayAsync();
            var before = peer.Requests.Count(x => x.Path == "/drop");
            var drop = Tool("test__drop");
            await system.HandleAsync(drop);
            Require((bool?)Json(drop)["result"]?["isError"] == true &&
                peer.Requests.Count(x => x.Path == "/drop") == before + 1, "Connect bodyless attempts " + peer.Requests.Count + " " + Raw(drop));
            var ok = Tool("test__ok");
            await system.HandleAsync(ok);
            Require((bool?)Json(ok)["result"]?["structuredContent"]?["ok"] == true &&
                peer.Requests.Last().Headers.ContainsKey("User-Agent"), "Connect did not accept JSON with trailing semicolon");
        }
        finally
        {
            File.Delete(plan);
            File.Delete(api);
            dir.Delete();
        }
    }

    private static void SchemaChecks()
    {
        static bool Matches(string schema, string value) => GatewaySchema.Validate(ParseObject(schema), JsonNode.Parse(value)) == null;
        Require(!Matches("""{"const":9007199254740992}""", "9007199254740993") &&
            !Matches("""{"enum":[9007199254740993]}""", "9007199254740992") &&
            !Matches("""{"maximum":9007199254740992}""", "9007199254740993") &&
            !Matches("""{"maximum":3}""", "1e400") &&
            Matches("""{"const":1.20}""", "12e-1") &&
            Matches("""{"uniqueItems":true}""", "[9007199254740992,9007199254740993]") &&
            !Matches("""{"uniqueItems":true}""", "[10.0,1e1]"), "Numeric equality or bounds lost precision");
        Require(!Matches("""{"required":true}""", "{}") &&
            !Matches("""{"maxLength":"10"}""", "\"text\"") &&
            !Matches("""{"minItems":-1}""", "[]") &&
            !Matches("""{"format":"uuid"}""", "\"+6da7511-0286-47b0-a3d1-5c08a7703ec0\""), "Malformed schema or UUID accepted");
        var key = new string('x', 5000);
        var input = new JsonObject { [key] = new JsonArray(1, 2, "bad") };
        var error = GatewaySchema.Validate(ParseObject("""{"additionalProperties":{"items":{"type":"integer"}}}"""), input);
        Require(error is { Length: < 256 } && error.Contains("[2]"), "Diagnostic path unbounded or inaccurate");
    }
}
