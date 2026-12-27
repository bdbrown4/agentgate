using System.Text.Json.Nodes;
using AgentGate.Connect.Testing;

sealed partial class Consumer
{
    private static async Task<object> ReadOnly(JsonObject c)
    {
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        {
            BaseAddress = new Uri($"http://127.0.0.1:{c["port"]!.GetValue<int>()}"),
            Timeout = TimeSpan.FromSeconds(10)
        };
        async ValueTask<ContractResponse> Exchange(ContractRequest req, CancellationToken ct)
        {
            using var post = new HttpRequestMessage(HttpMethod.Post, req.Path);
            post.Content = new StringContent(req.Body.ToJsonString());
            post.Content.Headers.Clear();
            foreach (var (key, value) in req.Headers)
                if (!post.Headers.TryAddWithoutValidation(key, value)) post.Content.Headers.Add(key, value);
            using var reply = await http.SendAsync(post, ct);
            return new((int)reply.StatusCode, (await reply.Content.ReadFromJsonAsync<JsonObject>(ct))!);
        }
        async ValueTask<JsonObject> State(CancellationToken ct)
        {
            using var reply = await http.PostAsJsonAsync("/state", new {}, ct);
            return (await reply.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<JsonObject>(ct))!;
        }
        async ValueTask<ContractOutcome> Browser(string name, JsonObject input, CancellationToken ct)
        {
            using var reply = await http.PostAsJsonAsync("/browser", new { name, input }, ct);
            return (await reply.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<ContractOutcome>(ct))!;
        }
        static JsonObject Project(ContractOutcome result) =>
            (result.ToolError ?? (string?)result.Data?["error"]) == "insufficient stock"
                ? new JsonObject { ["unavailable"] = true } : result.Data!["quote"]!.AsObject();
        try
        {
            return await ReadOnlyContract.RunAsync("quote_cart", c["input"]!.AsObject(),
                c["expected"]!.AsObject(), State, Exchange, Browser, (bool)c["project"]! ? Project : null);
        }
        catch (ContractFailure e) { return e.Message; }
    }
}
