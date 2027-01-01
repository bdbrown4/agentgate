using System.Diagnostics;
using System.Text.Json.Nodes;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public static partial class Federation
{
    internal sealed partial class Peer
    {
        private delegate Task<JsonObject> Request(string method, JsonObject args);

        private sealed record ParameterHeader(string Name, string Kind, string[] Path);
        private readonly Dictionary<string, ParameterHeader[]> bindings = new(StringComparer.Ordinal);

        private static ParameterHeader[] ParameterHeaders(JsonObject schema)
        {
            var headers = new List<ParameterHeader>();
            HashSet<string> names = new(StringComparer.OrdinalIgnoreCase);
            void Walk(JsonNode? item, string[]? path, int depth)
            {
                Check(depth <= 64);
                if (item is not JsonObject field) return;
                if (field.ContainsKey("x-mcp-header"))
                {
                    var name = Str(field["x-mcp-header"]);
                    var type = Str(field["type"]);
                    Check(path is { Length: > 0 } && name != null && OutboundHttp.HeaderName(name) &&
                        OutboundHttp.HeaderName("Mcp-Param-" + name) && names.Add(name) &&
                        type is "string" or "integer" or "boolean");
                    headers.Add(new("Mcp-Param-" + name, type, path));
                }
                if (field["properties"] is JsonObject props)
                    foreach (var (key, value) in props)
                        Walk(value, path == null ? null : [.. path, key], depth + 1);
                // Only a direct path through properties can identify a value.
                foreach (var key in new[] { "items", "additionalProperties", "not", "if", "then", "else", "contains" })
                    Walk(field[key], null, depth + 1);
                foreach (var key in new[] { "allOf", "anyOf", "oneOf", "prefixItems" })
                    if (field[key] is JsonArray group)
                        foreach (var choice in group) Walk(choice, null, depth + 1);
                foreach (var key in new[] { "patternProperties", "$defs", "definitions", "dependentSchemas" })
                    if (field[key] is JsonObject group)
                        foreach (var choice in group) Walk(choice.Value, null, depth + 1);
            }
            Walk(schema, [], 0);
            return [.. headers];
        }

        private static string WireValue(string text)
        {
            if (!text.StartsWith(' ') && !text.EndsWith(' ') && text.All(c => c >= 32 && c <= 126) &&
                !(text.StartsWith("=?base64?", StringComparison.Ordinal) && text.EndsWith("?=", StringComparison.Ordinal)))
                return text;
            return "=?base64?" + Convert.ToBase64String(Utf8.GetBytes(text)) + "?=";
        }

        private void ToolHeaders(Dictionary<string, string> headers, JsonObject parameters)
        {
            var name = Str(parameters["name"]) ?? throw Invalid();
            headers["mcp-name"] = WireValue(name);
            foreach (var field in bindings[name])
            {
                JsonNode? value = parameters["arguments"];
                bool present = true;
                foreach (var key in field.Path)
                    if (value is not JsonObject obj || !obj.TryGetPropertyValue(key, out value))
                    {
                        present = false;
                        break;
                    }
                if (!present) continue;
                headers[field.Name] = field.Kind switch
                {
                    "string" => WireValue(Str(value) ?? throw Invalid()),
                    "integer" when JsonNumber.SafeInteger(value, out var n) =>
                        n.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    "boolean" when value is JsonValue b && b.TryGetValue<bool>(out var flag) => flag ? "true" : "false",
                    _ => throw Invalid()
                };
            }
        }

        private async Task CloseAsync(Dictionary<string, string> headers)
        {
            try { await ExchangeAsync("close", null, headers, CancellationToken.None); }
            catch { /* Cleanup must not mask a completed result. */ }
        }

        private async Task WithConnectionAsync(Func<Request, Task> execute, bool startup, CancellationToken token, Func<bool> expired)
        {
            if (Version == Current)
            {
                await execute(async (method, args) =>
                {
                    Dictionary<string, string> h = new() { ["mcp-protocol-version"] = Current, ["mcp-method"] = method };
                    if (method == "tools/call") ToolHeaders(h, args);
                    args["_meta"] = new JsonObject
                    {
                        ["io.modelcontextprotocol/protocolVersion"] = Current,
                        ["io.modelcontextprotocol/clientCapabilities"] = new JsonObject()
                    };
                    return (await ExchangeAsync(method, args, h, token, expired)).Result!;
                });
                return;
            }
            var init = await ExchangeAsync("initialize", new JsonObject
            {
                ["protocolVersion"] = "2025-11-25",
                ["capabilities"] = new JsonObject(),
                ["clientInfo"] = new JsonObject { ["name"] = "agentgate", ["version"] = AgentGateway.SdkVersion }
            }, null, token, expired);
            Dictionary<string, string> headers = [];
            if (!string.IsNullOrEmpty(init.Session)) headers["mcp-session-id"] = init.Session;
            try
            {
                var revision = Str(init.Result!["protocolVersion"]);
                Check(revision != null && revision != Current && ProtocolVersions.Contains(revision));
                if (startup) VersionSeen(revision, Str(init.Result["serverInfo"]?["version"]), true);
                headers["mcp-protocol-version"] = revision;
                await ExchangeAsync("notifications/initialized", new(), headers, token, expired);
                await execute(async (method, args) => (await ExchangeAsync(method, args, headers, token, expired)).Result!);
            }
            finally
            {
                if (!string.IsNullOrEmpty(init.Session)) _ = CloseAsync(headers);
            }
        }

        private static JsonObject Descriptor(JsonObject raw)
        {
            JsonObject selected = new();
            foreach (var k in new[] { "inputSchema", "outputSchema" })
            {
                if (k == "outputSchema" && !raw.ContainsKey(k)) continue;
                var schema = raw[k] as JsonObject ?? throw Invalid();
                Check(Str(schema["type"]) == "object" && !schema.ContainsKey("~standard"));
                if (k == "outputSchema")
                {
                    JsonObject tool = new() { ["inputSchema"] = new JsonObject { ["type"] = "object" }, ["outputSchema"] = schema.DeepClone() };
                    var project = GatewaySchema.Compact(tool);
                    selected[k] = (project == null ? tool[k] : tool[k]!["anyOf"]![0])!.DeepClone();
                }
                else selected[k] = schema.DeepClone();
            }
            if (raw.ContainsKey("annotations"))
            {
                foreach (var (key, item) in raw["annotations"] as JsonObject ?? throw Invalid())
                    Check(!Hint(key) || item is JsonValue v && v.TryGetValue<bool>(out _));
            }
            if (Str(raw["title"]) is { } title) selected["title"] = CleanMetadata(title, 256);
            if (Str(raw["description"]) is { } text) selected["description"] = CleanMetadata(text);
            return selected;
        }

        internal async Task DiscoverToolsAsync(CancellationToken parent)
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(parent);
            deadline.CancelAfter(Spec.TimeoutMs ?? 30000);
            var policies = ((FederatedMcp)Spec).Tools;
            Dictionary<string, JsonObject> selected = new(StringComparer.Ordinal);
            await WithConnectionAsync(async request =>
            {
                if (Version == Current)
                {
                    var info = await request("server/discover", new());
                    Check(info["supportedVersions"] is JsonArray revisions && revisions.Any(v => Str(v) == Current));
                    var server = info["_meta"]?["io.modelcontextprotocol/serverInfo"] ?? info["serverInfo"];
                    VersionSeen(Current, Str(server?["version"]));
                }
                HashSet<string> cursors = new(StringComparer.Ordinal);
                JsonObject query = new();
                for (int page = 0; page < 20; page++)
                {
                    var doc = await request("tools/list", query);
                    foreach (var item in doc["tools"] as JsonArray ?? throw Invalid())
                    {
                        var key = Str(item?["name"]) ?? throw Invalid();
                        if (policies.ContainsKey(key)) selected.Add(key, Descriptor(item!.AsObject()));
                    }
                    if (!doc.ContainsKey("nextCursor")) return;
                    var cursor = Str(doc["nextCursor"]);
                    Check(!string.IsNullOrEmpty(cursor) && cursors.Add(cursor));
                    query = new() { ["cursor"] = cursor };
                }
                throw Invalid();
            }, true, deadline.Token, () => deadline.IsCancellationRequested && !parent.IsCancellationRequested);

            foreach (var (name, policy) in policies)
            {
                var spec = selected[name];
                spec["name"] = Prefix + name;
                if (Version == Current) bindings[name] = ParameterHeaders(spec["inputSchema"]!.AsObject());
                Tools.Add(new(Prefix + name, Str(spec["description"]) ?? "", spec["inputSchema"]!.AsObject(),
                    (args, call) => InvokeToolAsync(name, args, call), policy.Public, policy.Scopes, Str(spec["title"]),
                    spec["outputSchema"] as JsonObject, policy.Annotations, Spec.TimeoutMs, policy.RequiresApproval));
            }
            Contracts(selected.Values);
        }

        private async ValueTask<JsonObject> InvokeToolAsync(string name, JsonObject args, CallContext call)
        {
            try
            {
                var start = Stopwatch.GetTimestamp();
                JsonObject result = new();
                await WithConnectionAsync(async request =>
                {
                    var reply = await request("tools/call", new JsonObject { ["name"] = name, ["arguments"] = args.DeepClone() });
                    Check(!reply.ContainsKey("error") && (!reply.ContainsKey("isError") || (bool?)reply["isError"] == false)
                        && (!reply.ContainsKey("resultType") || Str(reply["resultType"]) == "complete")
                        && reply["content"] is JsonArray parts && parts.All(v => Str(v?["type"]) != null));
                    result["content"] = reply["content"]!.DeepClone();
                    if (reply.ContainsKey("structuredContent"))
                        result["structuredContent"] = (reply["structuredContent"] as JsonObject ?? throw Invalid()).DeepClone();
                }, false, call.Cancellation, () => call.TimeoutElapsed?.Invoke() ?? Stopwatch.GetElapsedTime(start).TotalMilliseconds >= (Spec.TimeoutMs ?? 30000));
                return result;
            }
            catch
            {
                return new JsonObject
                {
                    ["isError"] = true,
                    ["content"] = new JsonArray(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = "The upstream MCP tool could not complete the request."
                    })
                };
            }
        }
    }
}
