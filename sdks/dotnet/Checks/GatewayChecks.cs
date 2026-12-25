using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static DefaultHttpContext Context(string path = "/mcp", string? body = null, string? method = null)
    {
        var http = new DefaultHttpContext();
        http.Request.Scheme = "http";
        http.Request.Host = new("localhost");
        http.Request.Path = path;
        http.Request.Method = method ?? (body == null ? "GET" : "POST");
        if (body != null)
        {
            http.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(body));
            http.Request.ContentType = "application/json";
            http.Request.ContentLength = http.Request.Body.Length;
        }
        http.Response.Body = new MemoryStream();
        return http;
    }

    private static string Raw(HttpContext http) => Encoding.UTF8.GetString(((MemoryStream)http.Response.Body).ToArray());
    private static JsonNode Json(HttpContext http) => JsonNode.Parse(Raw(http))!;
    private static void Require(bool ok, string context)
    {
        if (!ok) throw new InvalidOperationException(context);
    }

    private static DefaultHttpContext Tool(string name, bool progress = false, JsonObject? arguments = null, JsonObject? meta = null)
    {
        var request = new JsonObject
        {
            ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = "tools/call",
            ["params"] = new JsonObject
            {
                ["name"] = name,
                ["arguments"] = arguments?.DeepClone() ?? new JsonObject(),
                ["_meta"] = progress ? new JsonObject { ["progressToken"] = "p" } : meta?.DeepClone()
            }
        };
        var context = Context(body: request.ToJsonString());
        if (progress) context.Request.Headers.Accept = "text/event-stream";
        return context;
    }

    private const string Site = "http://localhost";
    private static JsonObject Obj => new() { ["type"] = "object" };
    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);
    private static async Task ExpectAbort(Task task)
    {
        try { await task.WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (OperationCanceledException) { return; }
        throw new Exception("Host cancellation was hidden");
    }
}
