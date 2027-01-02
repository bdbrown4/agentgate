using System.Text.Json;
using System.Text.Json.Nodes;

namespace AgentGate.Connect.Testing;

/// <summary>POST the body to this application-relative path with these headers.</summary>
public sealed record ContractRequest(string Path, IReadOnlyDictionary<string, string> Headers, JsonObject Body);

/// <summary>HTTP status and decoded JSON-RPC envelope.</summary>
public sealed record ContractResponse(int Status, JsonObject Body);

/// <summary>Either structured data or a confirmed tool error. Throw on browser or transport failure.</summary>
public sealed record ContractOutcome(JsonObject? Data = null, string? ToolError = null);

/// <summary>Fixed labels only. Application data and adapter exceptions are excluded.</summary>
public sealed class ContractFailure : Exception
{
    /// <summary>setup, mcp, webmcp or a2a.</summary>
    public string Protocol { get; }
    /// <summary>The failed check within the route.</summary>
    public string Stage { get; }

    internal ContractFailure(string protocol, string stage)
        : base($"Read-only contract failed: {protocol}/{stage}") => (Protocol, Stage) = (protocol, stage);
}

/// <summary>Application-owned tests of one read-only operation across three entry points.</summary>
public static class ReadOnlyContract
{
    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidOperationException();
    }

    internal static JsonObject Copy(JsonObject source, bool nonempty = false)
    {
        var copy = JsonNode.Parse(source.ToJsonString())!.AsObject();
        Require(!nonempty || copy.Count > 0);
        CheckNumbers(copy);
        return copy;
    }

    private static void CheckNumbers(JsonNode? node)
    {
        if (node is JsonArray items)
        {
            foreach (var item in items) CheckNumbers(item);
        }
        else if (node is JsonObject obj)
        {
            foreach (var entry in obj) CheckNumbers(entry.Value);
        }
        else if (node?.GetValueKind() == JsonValueKind.Number)
        {
            var number = node.GetValue<double>();
            Require(double.IsFinite(number) && (!double.IsInteger(number) || Math.Abs(number) <= 9007199254740991d));
        }
    }

    private static ContractRequest Request(string tool, JsonObject input, string id, bool mcp)
    {
        var headers = new Dictionary<string, string>
        {
            ["Content-Type"] = "application/json",
            ["Accept"] = "application/json"
        };
        JsonObject parameters;
        if (mcp)
        {
            headers["Accept"] += ", text/event-stream";
            parameters = new() { ["name"] = tool, ["arguments"] = input };
        }
        else
        {
            headers["A2A-Version"] = "1.0";
            parameters = new()
            {
                ["message"] = new JsonObject
                {
                    ["role"] = "ROLE_USER",
                    ["messageId"] = Guid.NewGuid().ToString(),
                    ["parts"] = new JsonArray(new JsonObject { ["data"] = input })
                },
                ["configuration"] = new JsonObject { ["acceptedOutputModes"] = new JsonArray("application/json") }
            };
        }
        return new(mcp ? "/mcp" : "/a2a", headers, new JsonObject
        {
            ["id"] = id,
            ["jsonrpc"] = "2.0",
            ["method"] = mcp ? "tools/call" : "SendMessage",
            ["params"] = parameters
        });
    }

    private static ContractOutcome Decode(ContractResponse reply, string id, bool mcp)
    {
        var body = reply.Body;
        Require(reply.Status == 200 && (string?)body["id"] == id &&
            (string?)body["jsonrpc"] == "2.0" && !body.ContainsKey("error"));
        var result = body["result"]!.AsObject();
        if (mcp)
        {
            var content = result["content"]!.AsArray();
            if (result.ContainsKey("isError") && result["isError"]!.GetValue<bool>())
            {
                var part = content[0]!.AsObject();
                Require((string?)part["type"] == "text" && !result.ContainsKey("structuredContent"));
                return new(ToolError: (string?)part["text"]);
            }
            return new(result["structuredContent"]!.AsObject());
        }
        var message = result["message"]!.AsObject();
        Require(!result.ContainsKey("task") && (string?)message["role"] == "ROLE_AGENT" &&
            !string.IsNullOrWhiteSpace((string?)message["messageId"]));
        var parts = message["parts"]!.AsArray();
        Require(parts.Count == 1);
        var data = parts[0]!.AsObject();
        Require(!data.ContainsKey("text") && !data.ContainsKey("raw") && !data.ContainsKey("url"));
        return new(data["data"]!.AsObject());
    }

    /// <summary>
    /// Dispatch MCP, WebMCP and A2A 1.0 once each, in order. Compare a nonempty
    /// state snapshot before and after each call, including on invocation failure.
    /// Project maps the result to a nonempty object for exact comparison with expected.
    /// Use isolated transports and disposable fixtures. There is no rollback.
    /// </summary>
    public static async Task<IReadOnlyList<string>> RunAsync(
        string tool, JsonObject input, JsonObject expected,
        Func<CancellationToken, ValueTask<JsonObject>> observe,
        Func<ContractRequest, CancellationToken, ValueTask<ContractResponse>> exchange,
        Func<string, JsonObject, CancellationToken, ValueTask<ContractOutcome>> webMcp,
        Func<ContractOutcome, JsonObject>? project = null,
        CancellationToken cancellation = default)
    {
        string protocol = "setup", stage = "setup";
        try
        {
            Require(!string.IsNullOrWhiteSpace(tool));
            ArgumentNullException.ThrowIfNull(observe);
            ArgumentNullException.ThrowIfNull(exchange);
            ArgumentNullException.ThrowIfNull(webMcp);
            var args = Copy(input);
            var target = Copy(expected, true);
            JsonObject? baseline = null;
            List<string> passed = [];
            foreach (var route in new[] { "mcp", "webmcp", "a2a" })
            {
                cancellation.ThrowIfCancellationRequested();
                protocol = route;
                stage = "before";
                var before = Copy(await observe(cancellation), true);
                baseline ??= before;
                stage = "state";
                Require(JsonNode.DeepEquals(baseline, before));
                var id = Guid.NewGuid().ToString();
                ContractResponse? reply = null;
                ContractOutcome? result = null;
                cancellation.ThrowIfCancellationRequested();
                stage = "invoke";
                try
                {
                    if (route == "webmcp") result = await webMcp(tool, Copy(args), cancellation);
                    else reply = await exchange(Request(tool, Copy(args), id, route == "mcp"), cancellation);
                }
                finally
                {
                    stage = "after";
                    var after = Copy(await observe(cancellation), true);
                    stage = "state";
                    Require(JsonNode.DeepEquals(before, after));
                    stage = "invoke";
                }
                cancellation.ThrowIfCancellationRequested();
                stage = "response";
                if (route != "webmcp") result = Decode(reply!, id, route == "mcp");
                ArgumentNullException.ThrowIfNull(result);
                if (result.Data is { } data)
                {
                    Require(result.ToolError is null);
                    result = new(Copy(data));
                }
                else Require(!string.IsNullOrWhiteSpace(result.ToolError));
                stage = "project";
                var actual = Copy(project == null ? result.Data! : project(result), true);
                stage = "expect";
                Require(JsonNode.DeepEquals(actual, target));
                passed.Add(route);
            }
            return passed;
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            throw new OperationCanceledException(cancellation);
        }
        catch (Exception)
        {
            throw new ContractFailure(protocol, stage);
        }
    }
}
