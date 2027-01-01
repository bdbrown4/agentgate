using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    private readonly record struct McpCallKey(string PrincipalId, string SessionId, string RequestId);

    // One instance per RPC, including each member of a legacy batch.
    private sealed class McpRequest(HttpContext http, Principal caller, string sessionId, JsonObject? body,
        bool modern, bool progress)
    {
        public HttpContext Http { get; } = http;
        public Principal Caller { get; } = caller;
        public JsonObject? Body { get; } = body;
        public string? Method { get; } = Str(body?["method"]);
        public JsonNode? Id { get; } = AgentGateway.Id(body);
        public JsonObject Parameters { get; } = body?["params"] as JsonObject ?? new();
        public bool Modern { get; } = modern;
        public bool Progress { get; } = progress;
        public bool ApprovalPending { get; set; }

        public McpCallKey Key(JsonNode? id) =>
            new(Caller.Id, Modern ? "" : sessionId, id?.ToJsonString() ?? "null");
    }

    private async Task<JsonObject?> HandleRpcAsync(McpRequest request)
    {
        var analytics = options.McpAnalytics;
        var outcome = "error";
        try
        {
            var result = await DispatchRpcAsync(request);
            // Preflight host-produced JSON before a batch or SSE response commits.
            if (result != null && request.Method is "tools/call" or "resources/read" or "prompts/get")
                _ = result.ToJsonString();
            if (analytics != null) outcome = McpAnalytics.Outcome(result, request.ApprovalPending);
            return result;
        }
        catch (OperationCanceledException) when (request.Http.RequestAborted.IsCancellationRequested)
        {
            outcome = "cancelled";
            throw;
        }
        catch (Exception ex) when (!request.Http.Response.HasStarted)
        {
            LogFailure(Logger(request.Http), "MCP request", ex);
            return RpcError(request.Id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
        }
        finally
        {
            if (analytics != null && CountableId(request.Body) && Str(request.Body?["jsonrpc"]) == "2.0")
                analytics.Observe(request.Http.Request, request.Method, request.Modern, outcome);
        }
    }

    private async Task<JsonObject?> DispatchRpcAsync(McpRequest request)
    {
        var body = request.Body;
        var method = request.Method;
        if (method == "notifications/cancelled")
        {
            if (request.Parameters["requestId"] is { } target)
                await CancelMcpCallAsync(request.Key(target));
            return null;
        }

        var notification = method != null && body?.ContainsKey("id") == false;
        var response = method == null && body != null && Str(body["jsonrpc"]) == "2.0"
            && (body.ContainsKey("result") || body.ContainsKey("error"));
        if (notification || response) return null;
        if (method == null || Str(body?["jsonrpc"]) != "2.0")
            return RpcError(request.Id, -32600, "Invalid Request");

        switch (method)
        {
            case "initialize" when !request.Modern:
                return InitializeMcp(request);
            case "ping" when !request.Modern:
                return McpReply(request, new());
            case "server/discover" when request.Modern:
                return McpReply(request, new()
                {
                    ["supportedVersions"] = Strings(versions),
                    ["capabilities"] = Capabilities(),
                    ["instructions"] = Instructions()
                });
            case "tools/list" or "resources/list" or "prompts/list":
                var category = method[..method.IndexOf('/')];
                return McpReply(request, new() { [category] = Visible(category, request.Caller) });
            case "tools/call" or "prompts/get" or "resources/read":
                return await InvokeMcpEntryAsync(request, method[..method.IndexOf('/')]);
            default:
                return RpcError(request.Id, -32601, "Method not found: " + method);
        }
    }

    private async Task CancelMcpCallAsync(McpCallKey key)
    {
        // Ambiguous request ids must not cancel an unrelated operation.
        CancellationTokenSource? scope;
        lock (callLock)
            scope = activeCalls.TryGetValue(key, out var group) && group.Count == 1 ? group.First() : null;
        if (scope == null) return;
        try { await scope.CancelAsync(); }
        catch (ObjectDisposedException) { /* The call finished after the lookup. */ }
    }

    private JsonObject InitializeMcp(McpRequest request)
    {
        var requested = Str(request.Parameters["protocolVersion"]);
        var protocol = requested != null && versions.Contains(requested) ? requested : versions[0];
        var key = StartSession(request.Caller, protocol);
        if (key == null) return RpcError(request.Id, -32000, "Maximum active sessions reached");
        request.Http.Response.Headers["Mcp-Session-Id"] = key;
        return McpReply(request, new()
        {
            ["protocolVersion"] = protocol,
            ["serverInfo"] = Copy(info),
            ["instructions"] = Instructions(),
            ["capabilities"] = Capabilities()
        });
    }

    private async Task<JsonObject?> InvokeMcpEntryAsync(McpRequest request, string kind)
    {
        var parameters = request.Parameters;
        var name = Str(parameters[kind == "resources" ? "uri" : "name"]) ?? "";
        var item = entries[kind].Get(name);
        // Resolve policy before inspecting even the shape of the arguments.
        if (item == null || !request.Caller.Has(item.Scopes))
        {
            if (item != null && kind == "tools")
                Emit(new JsonObject { ["type"] = "tool_call", ["tool"] = name, ["agent"] = request.Caller.Name, ["ok"] = false });
            return RpcError(request.Id, -32602, $"Unknown {kind[..^1]}: {name}");
        }
        var meta = parameters["_meta"] as JsonObject ?? new();
        var call = new CallContext(this, request.Http, request.Caller, request.Id?.DeepClone(),
            request.Http.RequestAborted, name, meta, request.Modern ? meta[CapabilitiesKey] as JsonObject : null);
        if (kind == "tools") return await InvokeMcpToolAsync(request, item, call);

        var args = parameters["arguments"] as JsonObject ?? new();
        if (kind == "prompts")
        {
            if (parameters["arguments"] is not (null or JsonObject))
                return RpcError(request.Id, -32602, "Expected prompt arguments object");
            if (item.Info["arguments"] is JsonArray declared)
            {
                foreach (var arg in declared.OfType<JsonObject>())
                {
                    if (Bool(arg["required"]) && Str(arg["name"]) is string field && args[field] == null)
                        return RpcError(request.Id, -32602, $"Missing required argument for {name}: {field}");
                }
            }
        }
        try { return McpReply(request, Copy(await item.Handler(args, call))); }
        catch (OperationCanceledException) when (request.Http.RequestAborted.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            LogFailure(Logger(request.Http), name, ex);
            return RpcError(request.Id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
        }
    }

    private static JsonObject ResponseMetadata(JsonObject result)
    {
        if (result["_meta"] is JsonObject metadata) return metadata;
        var empty = new JsonObject();
        result["_meta"] = empty;
        return empty;
    }

    private JsonObject McpReply(McpRequest request, JsonObject output)
    {
        if (!request.Modern) return Result(request.Id, output);

        output["resultType"] ??= "complete";
        ResponseMetadata(output)[ServerInfoKey] = Copy(info);
        if (request.Method == "server/discover")
        {
            output["ttlMs"] = 3_600_000;
            output["cacheScope"] = "public";
        }
        else if (request.Method is "tools/list" or "resources/list" or "prompts/list" or "resources/read")
        {
            output["ttlMs"] = 60_000;
            output["cacheScope"] = "private";
            var headers = request.Http.Response.Headers;
            headers.CacheControl = "private, no-store";
            headers.Vary = MergeVary(headers.Vary.ToString(), "Authorization, X-API-Key");
        }
        return Result(request.Id, output);
    }
}
