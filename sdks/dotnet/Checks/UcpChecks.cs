using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    internal static async Task UcpChecks()
    {
        const string profile = "https://assistant.example/.well-known/ucp";
        var platform = UcpGateway.CatalogPlatform();
        foreach (var cap in new[] { "cart", "checkout" })
        {
            platform["ucp"]!["capabilities"]!["dev.ucp.shopping." + cap] = new JsonArray(new JsonObject
            {
                ["version"] = UcpGateway.Version, ["spec"] = "https://ucp.dev/shopping/" + cap,
                ["schema"] = "https://ucp.dev/shopping/" + cap + ".json"
            });
        }
        var platforms = new JsonObject { [profile] = platform };
        static JsonObject Product(string currency, string description = "Fish & Chips <hot> 東京", int variants = 1)
        {
            JsonArray rows = [];
            for (var i = 0; i < variants; i++)
                rows.Add(new JsonObject { ["id"] = currency + i, ["title"] = "Each", ["currency"] = currency,
                    ["amount"] = 300, ["available"] = true });
            return new JsonObject { ["id"] = currency, ["title"] = "Meal", ["description"] = description, ["variants"] = rows };
        }
        string link = Site + "/review";
        ValueTask<JsonObject> Reply(UcpRequest request, CancellationToken token)
        {
            var response = ParseObject("""
                {"id":"basket","currency":"USD","line_items":[{"id":"item","item":{"id":"loaf","title":"Bread","price":500},
                "quantity":1,"totals":[{"type":"total","amount":500}]}],"totals":[{"type":"total","amount":500}]}
                """);
            response["continue_url"] = link;
            if (request.Operation == "create_checkout")
            {
                response["status"] = "requires_escalation";
                response["links"] = new JsonArray();
                response["payment"] = new JsonObject { ["instruments"] = new JsonArray() };
            }
            return ValueTask.FromResult(response);
        }

        JsonArray catalog = [Product("EUR"), Product("USD")];
        var timeout = false;
        var gateway = new UcpGateway(Site, platforms,
            (_, _) => timeout ? throw new TaskCanceledException("merchant details") : ValueTask.FromResult(catalog),
            new UcpCommerce((_, _) => ValueTask.FromResult<string?>("alice"),
                (_, once, _) => new ValueTask<JsonObject>(once()), (_, _, _) => ValueTask.FromResult(true),
                Cart: new(Reply), Checkout: new(Reply, Reply, Reply, Reply, Reply)));
        async Task<DefaultHttpContext> Post(string path, string body, int expected = 200)
        {
            var c = Context("/ucp/" + path, body);
            c.Request.Headers["UCP-Agent"] = $"profile=\"{profile}\"";
            c.Request.Headers["Request-Id"] = Guid.NewGuid().ToString();
            c.Request.Headers["Idempotency-Key"] = Guid.NewGuid().ToString();
            await gateway.HandleAsync(c);
            Require(c.Response.StatusCode == expected, $"UCP {path} returned {c.Response.StatusCode}, expected {expected}");
            return c;
        }

        const string filter = """{"context":{"currency":"USD"},"filters":{"price":{"max":500}}}""";
        var search = await Post("catalog/search", filter);
        Require(Json(search)["products"] is JsonArray { Count: 1 } items && (string?)items[0]!["id"] == "USD" &&
            Raw(search).Contains("Fish & Chips <hot> 東京"), "Currency filter or UTF-8 response");
        await Post("catalog/search", filter.Replace("USD", "CAD"), 400);
        var single = await Post("catalog/product", filter.Insert(1, "\"id\":\"USD\","));
        Require((string?)Json(single)["product"]?["id"] == "USD", "Earlier currency blocked product");
        catalog = [Product("USD", new string('<', 12_000), 250)];
        var large = await Post("catalog/product", """{"id":"USD"}""");
        Require(large.Response.Body.Length is > 3_000_000 and < (4 << 20), "Wire exceeded catalog byte limit");
        // Some Unicode characters are escaped even by the relaxed JSON encoder.
        catalog = [Product("USD", string.Concat(Enumerable.Repeat("🍞", 4_500)), 100)];
        await Post("catalog/product", """{"id":"USD"}""", 500);

        timeout = true;
        var tool = Tool("search_catalog", arguments: new JsonObject
        {
            ["meta"] = new JsonObject { ["ucp-agent"] = new JsonObject { ["profile"] = profile } },
            ["catalog"] = new JsonObject { ["query"] = "bread" }
        });
        tool.Request.Path = "/ucp/mcp";
        await gateway.HandleAsync(tool);
        var error = Json(tool)["error"];
        Require((int?)error?["code"] == -32603 && (string?)error["data"]?["messages"]?[0]?["code"] == "internal_error"
            && !Raw(tool).Contains("merchant details"), "Merchant timeout lost UCP diagnostics or leaked internals");
        const string basket = """{"line_items":[{"item":{"id":"loaf"},"quantity":1}]}""";
        foreach (var path in new[] { "carts", "checkout-sessions" })
        {
            link = Site + "/review";
            Require((string?)Json(await Post(path, basket, 201))["continue_url"] == link, "Loopback handoff");
            foreach (var invalid in new[] { "http://localhost:8080/review", "http://127.0.0.1/review",
                "https://localhost/review", "http://user@localhost/review", "http://shop.example" })
            {
                link = invalid;
                await Post(path, basket, 500);
            }
        }
        Console.WriteLine("PASS UCP handoff, escalation, mixed currency, wire bytes and merchant timeout.");
    }
}
