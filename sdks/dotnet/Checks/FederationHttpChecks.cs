using AgentGate.Connect;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    public static async Task FederationHttpChecks()
    {
        var prototype = ParseObject("""
            {"type":"object","properties":{
              "q":{"type":"string","x-mcp-header":"Region"},
              "flag":{"type":"boolean","x-mcp-header":"Visible"},
              "routing":{"type":"object","properties":{"shard":{"type":"integer","x-mcp-header":"Shard"}}}
            }}
            """);
        const string current = "2026-07-28";
        var envelope = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        async Task<HttpResponseMessage> Respond(HttpRequestMessage message, CancellationToken token)
        {
            if (message.Method == HttpMethod.Delete) return new(HttpStatusCode.MethodNotAllowed);
            var body = ParseObject(await message.Content!.ReadAsStringAsync(token));
            var call = (string)body["method"]!;
            var result = new JsonObject();
            switch (call)
            {
                case "initialize": result["protocolVersion"] = "2025-11-25"; break;
                case "notifications/initialized": return new(HttpStatusCode.Accepted);
                case "server/discover": result["supportedVersions"] = new JsonArray(current); break;
                case "tools/list":
                    result["tools"] = new JsonArray(new JsonObject
                    {
                        ["name"]="find", ["description"]="Local catalog", ["inputSchema"]=prototype.DeepClone()
                    });
                    break;
                case "tools/call":
                    envelope.Clear();
                    foreach (var h in message.Headers.Concat(message.Content.Headers)) envelope[h.Key] = string.Join(",", h.Value);
                    result["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = "sentinel" });
                    break;
                default: throw new Exception("Unexpected request");
            }
            var text = new JsonObject { ["jsonrpc"]="2.0", ["id"]=body["id"]!.DeepClone(), ["result"]=result }
                .ToJsonString().Replace("sentinel", @"before\uD83D end \\uD83D \uD83D\uDC4D");
            var response = new HttpResponseMessage { Content = new ByteArrayContent(Encoding.UTF8.GetBytes(text)) };
            response.Content.Headers.TryAddWithoutValidation("Content-Type", "application/json;");
            if (call == "initialize") response.Headers.Add("Mcp-Session-Id", "temporary");
            return response;
        }
        var policy = new Dictionary<string, FederatedTool> { ["find"] = new(Public: true) };
        // A refused TLS handshake alone would not prove that the connection
        // was prevented. Check the listening sockets directly for attempts.
        using (var local = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0))
        {
            local.Start();
            var port = ((IPEndPoint)local.LocalEndpoint).Port;
            using var local6 = System.Net.Sockets.Socket.OSSupportsIPv6
                ? new System.Net.Sockets.TcpListener(IPAddress.IPv6Loopback, port) : null;
            local6?.Start();
            foreach (var source in new[] { "127.0.0.1", "localhost" })
            {
                var origin = $"https://{source}:{port}";
                var peer = new FederatedMcp("remote", origin + "/mcp", policy, TimeoutMs: 1500);
                try
                {
                    await Federation.CreateGatewayAsync(new("Test", Site), new([peer],
                        Controls: new(AllowedOrigins: [origin])));
                    throw new Exception("Private federation endpoint accepted");
                }
                catch (ArgumentException) when (source == "127.0.0.1") { }
                catch (InvalidOperationException error) when (source == "localhost" && error.Message.Contains("discovery")) { }
                Require(!local.Pending() && local6?.Pending() != true, "Federation opened a private connection");
            }
        }
        var upstream = new FederatedMcp("remote", "https://reserved.test/mcp", policy, current)
        {
            Headers = _ => ValueTask.FromResult<IReadOnlyDictionary<string, string>>(new Dictionary<string, string>
            {
                ["Authorization"] = "service:key=value", ["If-Match"] = "1", ["Content-Language"] = "en",
                ["Mcp-Param-Region"] = "ignored"
            }),
            Send = Respond
        };
        var site = new GatewayOptions("Test", Site);
        var gateway = await Federation.CreateGatewayAsync(site, new([upstream]));
        foreach (var city in new[] { "Mentor", "Zürich", " leading ", "=?base64?eA==?=" })
        {
            var c = Tool("remote__find", arguments: new JsonObject
            {
                ["q"] = city, ["flag"] = false, ["routing"] = new JsonObject { ["shard"] = 4 }
            });
            c.Request.Headers["Mcp-Param-Region"] = "ignored";
            await gateway.HandleAsync(c);
            var expected = city == "Mentor" ? city : "=?base64?" + Convert.ToBase64String(Encoding.UTF8.GetBytes(city)) + "?=";
            Require((string?)Json(c)["result"]?["content"]?[0]?["text"] == "before� end \\uD83D 👍" &&
                envelope["Authorization"] == "service:key=value" && envelope["If-Match"] == "1" &&
                envelope["Content-Language"] == "en" && envelope["Mcp-Param-Region"] == expected &&
                envelope["Mcp-Param-Visible"] == "false" && envelope["Mcp-Param-Shard"] == "4",
                "Federation did not preserve text or derive typed MCP headers");
        }
        var closed = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var older = await Federation.CreateGatewayAsync(site, new([upstream with { ProtocolVersion = "2025-11-25" }],
            Controls: new(OnEvent: e =>
            {
                if ((string?)e["operation"] == "close") closed.TrySetResult((string)e["outcome"]!);
            })));
        var request = Tool("remote__find", arguments: new JsonObject { ["q"] = "Paris" });
        await older.HandleAsync(request);
        Require(await closed.Task.WaitAsync(TimeSpan.FromSeconds(3)) == "ok" &&
            !envelope.Keys.Any(name => name.StartsWith("Mcp-Param-", StringComparison.OrdinalIgnoreCase)),
            "Legacy close or parameter mirroring incorrect");

        try
        {
            _ = await Federation.CreateGatewayAsync(site, new([upstream with
            {
                Headers = _ => ValueTask.FromResult<IReadOnlyDictionary<string, string>>(
                    new Dictionary<string, string> { ["X-Private"] = "invalid\nvalue" })
            }]));
            throw new Exception("Accepted a malformed header");
        }
        catch (ArgumentException error) when (error.Message.Contains("X-Private") && !error.Message.Contains("invalid\nvalue")) { }
        prototype["properties"]!["flag"]!["x-mcp-header"] = "rEgIoN";
        try
        {
            _ = await Federation.CreateGatewayAsync(site, new([upstream]));
            throw new Exception("Accepted a duplicate field");
        }
        catch (InvalidOperationException error) when (error.Message.Contains("discovery")) { }
        Console.WriteLine("PASS federated parameter binding, service headers, text, media parsing and session close.");
    }
}
