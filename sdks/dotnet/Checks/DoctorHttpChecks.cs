using AgentGate.Connect;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static LocalHttp.Reply DoctorRpc(LocalHttp.Request request, string mode)
    {
        var input = ParseObject(request.Body);
        var reply = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = input["id"]?.DeepClone() };
        switch ((string)input["method"]!)
        {
            case "server/discover":
                if (int.TryParse(mode, out var status)) return new([], "application/json", status);
                if (mode == "rpc-error")
                    reply["error"] = ParseObject("""{"code":-32602,"message":"Use initialize"}""");
                else
                    reply["result"] = ParseObject(mode == "invalid" ? "{}" : """{"supportedVersions":["2025-11-25"]}""");
                break;
            case "initialize":
                reply["result"] = ParseObject("""
                    {"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"Test","version":"1"}}
                    """);
                break;
            case "notifications/initialized":
                return new([], "application/json", 202);
            case "tools/list":
                reply["result"] = ParseObject("""
                    {"tools":[{"name":"lookup","description":"Look up","inputSchema":{"type":"object","properties":{"key":{"enum":[]}}}}]}
                    """);
                if (mode == "controls") reply["result"]!["tools"]![0]!["name"] = "name\u009b\u202e";
                var events = "event: log\ndata: not a JSON packet\n\nevent: message\ndata: " + reply.ToJsonString() + "\n\n";
                return new(Encoding.UTF8.GetBytes(events), "text/event-stream");
            default:
                throw new InvalidOperationException("Unexpected business tool call");
        }
        return LocalHttp.Reply.Json(reply.ToJsonString());
    }

    private static async Task DoctorSessionOrigins(Doctor doctor)
    {
        // Run the actual origin comparison offline. The public HTTPS transport
        // intentionally refuses a cross-origin loopback redirect before any
        // session can be issued, so loopback alone cannot exercise this branch.
        var validate = typeof(Doctor).GetMethod("AcceptSession",
            System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!
            .CreateDelegate<Func<Uri, Uri, IEnumerable<string>, string>>();
        const string marker = "fixture-session";
        var endpoint = new Uri("https://shop.example/mcp");
        Require(validate(endpoint, new("https://SHOP.EXAMPLE:443/rpc"), [marker]) == marker,
            "Same-origin session was refused");
        foreach (var issuer in new[] { "https://other.example/rpc", "https://shop.example:444/rpc", "http://shop.example/rpc" })
        {
            try { validate(endpoint, new(issuer), [marker]); throw new Exception("Accepted a different session origin"); }
            catch (InvalidDataException e) { Require(!e.Message.Contains(marker), "Session reflected in error"); }
        }

        foreach (var duplicate in new[] { false, true })
        {
            await using var server = new LocalHttp(r =>
            {
                if (r.Path == "/") return new("<a href=/mcp>Tools</a>"u8.ToArray(), "text/html");
                if (r.Method != "POST") return new([], "text/plain", r.Path == "/mcp" ? 405 : 404);
                if ((string?)ParseObject(r.Body)["method"] != "initialize") return DoctorRpc(r, "older");
                if (r.Path == "/mcp") return new([], Status: 307, Headers: "Location: /initialize\r\n");
                var field = "Mcp-Session-Id: " + marker + "\r\n";
                return DoctorRpc(r, "older") with { Headers = duplicate ? field + field : field };
            });
            var report = await doctor.CheckAsync(server.Url);
            var posts = server.Requests.Where(r => r.Method == "POST").ToArray();
            Require(report.Ok == !duplicate && !report.Format().Contains(marker) &&
                posts.Length == (duplicate ? 3 : 5) &&
                posts.Take(3).All(r => !r.Headers.ContainsKey("mcp-session-id")) &&
                posts.Skip(3).All(r => r.Headers.GetValueOrDefault("mcp-session-id") == marker),
                "Doctor failed to isolate session headers across initialization");
        }
    }

    internal static async Task DoctorHttpChecks()
    {
        var doctor = new Doctor(3_000);
        await DoctorSessionOrigins(doctor);
        static bool Matches(DoctorReport report, string id, string status) =>
            report.Checks.Any(c => c.Id == id && c.Status == status);
        var body = """
            <html><head>
            <link rel="mcp" href="rpc?tenant=one#setup">
            <link rel="alternate" type="text/markdown" href="index.md">
            <script type="application/ld+json; charset=UTF-8">
            {"@type":"Product","name":"Café & Tea","offers":{"@type":"Offer","price":4,"priceCurrency":"USD","availability":"InStock"}}
            </script>
            </head><body>Café
            &amp; Tea
            <a href="/docs/mcp">Documentation</a>
            <a href="https://other.example/llms.txt">Other site</a>
            <a href="llms.txt">Site guide</a>
            </body></html>
            """;
        await using (var shop = new LocalHttp(r => r.Path switch
        {
            "/" => new([], "text/plain", 302, "Location: /shop/?lang=en#home\r\n"),
            "/shop/?lang=en" => new(Gzip(Encoding.Latin1.GetBytes(body)), "text/html; charset=ISO-8859-1",
                Headers: "Content-Encoding: gzip\r\n"),
            "/shop/llms.txt" => new(Encoding.UTF8.GetBytes("Site guide"), "text/markdown"),
            "/shop/index.md" => new(Encoding.UTF8.GetBytes("Café & Tea"), "text/markdown"),
            "/shop/rpc?tenant=one" => r.Method == "POST" ? DoctorRpc(r, "older") : new([], "text/plain", 405),
            _ => new([], "text/plain", 404)
        }))
        {
            var report = await doctor.CheckAsync(shop.Url, new(Storefront: true));
            Require(report.Ok && report.ToolCalls == 0 && report.Listed.SequenceEqual(["lookup"]) &&
                (string?)report.Handshake?["method"] == "initialize" &&
                new[] { "catalog", "offers", "text", "markdown" }.All(id => Matches(report, "storefront." + id, "pass")) &&
                shop.Requests.Any(r => r.Path == "/shop/llms.txt") && !report.Format().Contains("tenant=one"),
                "Redirect, charset, server declaration or event handling: " + report.Format());
        }

        var entries = new JsonArray { ParseObject("""{"type":"application/mcp-server-card+json","url":"../card?v=2#info"}""") };
        for (int i = 0; i < 64; i++) entries.Add(new JsonObject());
        var catalog = new JsonObject { ["entries"] = entries };
        await using (var shop = new LocalHttp(r => r.Path switch
        {
            "/shop/" => new("<link rel=ai-catalog href=catalog><a href='/docs/mcp'>MCP</a>"u8.ToArray(), "text/html"),
            "/shop/catalog" => new([], "text/plain", 302, "Location: /spec/root/catalog.json?lang=en\r\n"),
            "/spec/root/catalog.json?lang=en" => new(Encoding.UTF8.GetBytes(catalog.ToJsonString()), "application/ai-catalog+json"),
            "/spec/card?v=2" => new("""{"remotes":[{"url":"rpc#anchor"}]}"""u8.ToArray(), "application/mcp-server-card+json"),
            "/spec/rpc" => r.Method == "POST" ? DoctorRpc(r, "rpc-error") : new([], "text/plain", 405),
            _ => new([], "text/plain", 404)
        }))
        {
            var report = await doctor.CheckAsync(shop.Url + "/shop/");
            Require(report.Ok && report.Listed.SequenceEqual(["lookup"]) && Matches(report, "catalog.limit", "warn") &&
                shop.Requests.All(r => r.Path != "/docs/mcp"), "Catalog selection: " + report.Format());
        }

        foreach (var (html, mode) in new[] {
            ("<a href='/docs/mcp'>Docs</a><div hidden><a href=mcp>Tools</a></div>", "501"),
            ("<a href='https://other.example/mcp'>Elsewhere</a><noscript><a href=mcp>Tools</a></noscript>", "409"),
            ("No link", "older"),
            ("<a href=mcp>Tools</a>", "401"), ("<a href=mcp>Tools</a>", "403"),
            ("<a href=mcp>Tools</a>", "invalid"), ("<a href=mcp>Tools</a>", "controls")
        })
        {
            const string product = """<script type="application/ld+json">{"@type":"Product","name":"Ham"}</script>Champagne""";
            await using var shop = new LocalHttp(r => r.Path switch
            {
                "/shop/" => new(Encoding.UTF8.GetBytes(product + html), "text/html"),
                "/shop/mcp" => r.Method == "POST" ? DoctorRpc(r, mode) : new("MCP"u8.ToArray(), "text/plain"),
                _ => new([], "text/plain", 404)
            });
            var report = await doctor.CheckAsync(shop.Url + "/shop/", new(Storefront: true));
            var success = mode is "501" or "409" or "older";
            var posts = shop.Requests.Where(r => r.Method == "POST").ToArray();
            Require(report.Ok == success && Matches(report, "storefront.text", "warn") &&
                posts.Length == (success || mode == "controls" ? 4 : 1) &&
                posts.All(r => r.Path == "/shop/mcp") && report.ToolCalls == 0 &&
                report.Format().IndexOfAny(['\u009b', '\u202e']) < 0 &&
                (html == "No link" || report.Checks.Any(c => c.Id == "discovery.mcp.endpoint" && c.DiscoverySource == "body-link")),
                "Legacy negotiation and discovery " + mode + ": " + report.Format());
        }

        var unclosed = string.Concat(Enumerable.Range(1, 150).Select(i => $"<p><b data-id='{i}'>"));
        await using (var page = new LocalHttp(_ => new(Encoding.UTF8.GetBytes(unclosed), "text/html")))
        {
            var report = await doctor.CheckAsync(page.Url);
            Require(report.Incomplete && report.Checks.Any(c => c.Observed.Contains("HTML exceeded")) &&
                page.Requests.Count == 1, "HTML parser limits: " + report.Format());
        }
        Console.WriteLine("PASS Doctor discovery, redirects, catalog limits, negotiation, charset, SSE, storefront and markup budget.");
    }
}
