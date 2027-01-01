using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace AgentGate.Connect;

public sealed partial class AgentGateway
{
    private const string ProtocolKey = "io.modelcontextprotocol/protocolVersion",
        CapabilitiesKey = "io.modelcontextprotocol/clientCapabilities", ServerInfoKey = "io.modelcontextprotocol/serverInfo";
    private readonly object sessionLock = new();
    private long sessionSequence;
    private sealed record Session(string Owner, string? Group, string Version)
    {
        internal int Requests;
        internal DateTime LastUsed;
        internal long Sequence;
        internal readonly List<Channel<string>> Streams = [];
    }
    private readonly Dictionary<string, Session> sessions = [];
    private readonly Dictionary<(string, string, string), HashSet<CancellationTokenSource>> activeCalls = [];
    private readonly object callLock = new();

    private static JsonObject RpcError(JsonNode? id, int code, string message, JsonObject? data = null)
    {
        var err = new JsonObject { ["code"] = code, ["message"] = message };
        if (data != null) err["data"] = data;
        return new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["error"] = err };
    }
    private static JsonObject Result(JsonNode? id, JsonObject value) =>
        new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["result"] = value };
    private static JsonArray TextContent(string text) => new(new JsonObject { ["type"] = "text", ["text"] = text });
    private static JsonObject Failed(string text) => new() { ["isError"] = true, ["content"] = TextContent(text) };
    private static JsonNode? Id(JsonObject? body) => body?["id"]?.GetValueKind() is JsonValueKind.Number or JsonValueKind.String
        ? body["id"] : null;
    private static bool CountableId(JsonObject? body) =>
        Id(body) is JsonValue id && (id.GetValueKind() == JsonValueKind.String ||
            id.TryGetValue<double>(out var n) && n == Math.Truncate(n) && Math.Abs(n) <= 9_007_199_254_740_991d);
    private static string DecodeName(string name)
    {
        if (name.Length < 11 || !name.StartsWith("=?base64?", StringComparison.Ordinal) || !name.EndsWith("?=", StringComparison.Ordinal))
            return name;
        try { return Encoding.UTF8.GetString(Convert.FromBase64String(name[9..^2])); }
        catch (FormatException) { return ""; }
    }

    /// <summary>Snapshot active MCP session ids for sending notifications to a specific connection.</summary>
    public string[] SessionIds() { lock (sessionLock) return [.. sessions.Keys]; }

    /// <summary>Send a JSON-RPC notification to active legacy SSE streams. A slow reader cannot block other streams.</summary>
    public bool Send(string sessionId, JsonObject message)
    {
        var text = "event: message\ndata: " + message.ToJsonString() + "\n\n";
        lock (sessionLock)
        {
            if (!sessions.TryGetValue(sessionId, out var session)) return false;
            foreach (var stream in session.Streams)
                if (!stream.Writer.TryWrite(text)) stream.Writer.TryComplete();
            return true;
        }
    }

    /// <summary>Send a notification to each active MCP session.</summary>
    public void Broadcast(JsonObject message)
    {
        foreach (var key in SessionIds()) Send(key, message);
    }

    /// <summary>Close a legacy session and finish its streams.</summary>
    public bool Close(string sessionId)
    {
        lock (sessionLock)
        {
            if (!sessions.Remove(sessionId, out var session)) return false;
            foreach (var stream in session.Streams) stream.Writer.TryComplete();
            return true;
        }
    }

    private string? StartSession(Principal p, string protocol)
    {
        var key = Guid.NewGuid().ToString();
        lock (sessionLock)
        {
            var now = DateTime.UtcNow;
            var cutoff = now.AddHours(-1);
            foreach (var item in sessions.Where(s => s.Value.Requests == 0 && s.Value.LastUsed < cutoff).ToArray())
                sessions.Remove(item.Key);
            var group = p.Anonymous ? null : p.Id;
            if (sessions.Count >= options.MaxSessions ||
                sessions.Values.Count(s => s.Group == group) >= options.MaxSessionsPerPrincipal)
            {
                var idle = sessions.Where(s => s.Value.Group == group && s.Value.Requests == 0)
                    .OrderBy(s => s.Value.Sequence).FirstOrDefault();
                if (idle.Key == null) return null;
                sessions.Remove(idle.Key);
            }
            sessions[key] = new(p.Anonymous ? Principal.Guest(key).Id : p.Id, group, protocol)
            { LastUsed = now, Sequence = ++sessionSequence };
        }
        return key;
    }

    private static void StreamHeaders(HttpContext c)
    {
        if (c.Response.HasStarted) return;
        c.Response.ContentType = "text/event-stream";
        c.Response.Headers.CacheControl = "no-cache";
    }
    private static async Task FrameAsync(HttpContext c, JsonNode payload)
    {
        StreamHeaders(c);
        await c.Response.WriteAsync("event: message\ndata: " + payload.ToJsonString() + "\n\n", c.RequestAborted);
        await c.Response.Body.FlushAsync(c.RequestAborted);
    }

    private async Task ChannelAsync(HttpContext c, Principal p, string sid, Session? session, bool modern)
    {
        if (modern) { c.Response.StatusCode = 405; return; }
        if (c.Request.Method == "DELETE" && p.Anonymous)
        {
            c.Response.Headers.Allow = "GET, POST";
            c.Response.StatusCode = 405;
            return;
        }
        var sse = Preference(c.Request.Headers.Accept, "text/event-stream");
        if (c.Request.Method == "GET" && (sid == "" || sse.Q == 0 || !sse.Explicit))
        {
            await JsonAsync(c, RpcError(null, -32600, "Session id and text/event-stream required"), 400);
            return;
        }
        if (session == null) { await JsonAsync(c, RpcError(null, -32001, "Session not found"), 404); return; }
        if (c.Request.Method == "DELETE")
        {
            Close(sid);
            c.Response.StatusCode = 204;
            return;
        }
        var stopping = c.RequestServices?.GetService<IHostApplicationLifetime>()?.ApplicationStopping ?? default;
        using var shutdown = stopping.Register(() =>
        {
            foreach (string id in SessionIds()) Close(id);
        });
        var queue = Channel.CreateBounded<string>(64);
        lock (sessionLock)
        {
            if (session.Streams.Count >= 5 || !sessions.ContainsKey(sid)) { c.Response.StatusCode = 400; return; }
            session.Streams.Add(queue);
        }
        try
        {
            StreamHeaders(c);
            await c.Response.WriteAsync(": connected\n\n", c.RequestAborted);
            await c.Response.Body.FlushAsync(c.RequestAborted);
            while (!c.RequestAborted.IsCancellationRequested)
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(c.RequestAborted);
                timeout.CancelAfter(TimeSpan.FromSeconds(15));
                string line;
                try { line = await queue.Reader.ReadAsync(timeout.Token); }
                catch (ChannelClosedException) { break; }
                catch (OperationCanceledException) when (!c.RequestAborted.IsCancellationRequested) { line = ": ping\n\n"; }
                await c.Response.WriteAsync(line, c.RequestAborted);
                await c.Response.Body.FlushAsync(c.RequestAborted);
            }
        }
        finally
        {
            lock (sessionLock) session.Streams.Remove(queue);
        }
    }

    private async Task McpAsync(HttpContext c, Principal p)
    {
        var h = c.Request.Headers;
        var sid = h["Mcp-Session-Id"].ToString();
        var version = h["Mcp-Protocol-Version"].ToString();
        Session? session;
        lock (sessionLock)
        {
            sessions.TryGetValue(sid, out session);
            if (session?.Owner != p.Id) session = null;
            if (session != null)
            {
                session.Requests++;
                session.LastUsed = DateTime.UtcNow;
                session.Sequence = ++sessionSequence;
            }
        }
        try { await DispatchMcpAsync(c, p, sid, version, session); }
        finally
        {
            if (session != null) lock (sessionLock)
            {
                session.Requests--;
                session.LastUsed = DateTime.UtcNow;
                session.Sequence = ++sessionSequence;
            }
        }
    }

    private async Task DispatchMcpAsync(HttpContext c, Principal p, string sid, string version, Session? session)
    {
        var h = c.Request.Headers;
        if (c.Request.Method != "POST")
        {
            await ChannelAsync(c, p, sid, session, string.CompareOrdinal(version, Current) >= 0);
            return;
        }
        JsonNode? raw;
        try { raw = await ReadJsonAsync(c.Request.Body, c.RequestAborted); }
        catch (JsonException) { await JsonAsync(c, RpcError(null, -32700, "Parse error"), 400); return; }
        var body = raw as JsonObject;
        var id = Id(body);
        var parameters = body?["params"] as JsonObject ?? new();
        var meta = parameters["_meta"] as JsonObject ?? new();
        var mv = Str(meta[ProtocolKey]);
        var method = Str(body?["method"]);
        var modern = string.CompareOrdinal(version == "" ? mv : version, Current) >= 0;
        Task Bad(int code, string reason) => JsonAsync(c, RpcError(id, code, reason), 400);
        if (!modern && sid != "" && session == null)
        {
            await JsonAsync(c, RpcError(null, -32001, "Session not found"), 404);
            return;
        }
        if (version != "" && !versions.Contains(version))
        {
            if (modern) await JsonAsync(c, RpcError(id, -32022, "Unsupported protocol version",
                new() { ["supported"] = Strings(versions), ["requested"] = version }), 400);
            else await Bad(-32600, "Unsupported MCP-Protocol-Version: " + version);
            return;
        }
        if (modern)
        {
            if (version == "") { await Bad(-32020, "MCP-Protocol-Version header is required"); return; }
            if (mv == null || meta[CapabilitiesKey] is not JsonObject)
            {
                await Bad(-32602, "Missing protocol version or client capabilities");
                return;
            }
            if (version != mv || string.IsNullOrEmpty(method) || method != h["Mcp-Method"].ToString())
            {
                await Bad(-32020, "Protocol or method header mismatch");
                return;
            }
            var key = method switch { "tools/call" or "prompts/get" => "name", "resources/read" => "uri", _ => null };
            if (key != null && parameters.ContainsKey(key) && (h["Mcp-Name"].Count == 0 ||
                DecodeName(h["Mcp-Name"].ToString()) != Str(parameters[key])))
            {
                await Bad(-32020, "Mcp-Name header mismatch");
                return;
            }
        }
        var accept = h.Accept.ToString() is { Length: > 0 } media ? media : "application/json";
        var sse = Preference(accept, "text/event-stream");
        var rpc = Preference(accept, "application/json");
        c.Response.Headers.Vary = MergeVary(c.Response.Headers.Vary.ToString(), "Accept");
        if (sse.Q == 0 && rpc.Q == 0)
        {
            await JsonAsync(c, RpcError(id, -32000, "Accept must allow application/json or text/event-stream"), 406);
            return;
        }
        var stream = sse.Q > rpc.Q || sse.Q == rpc.Q && sse.Explicit && meta.ContainsKey("progressToken");
        async Task<JsonObject?> Handle(JsonObject? request, bool negotiated, bool progress)
        {
            var analytics = options.McpAnalytics;
            var outcome = "error";
            try
            {
                var pending = false;
                var result = await HandleRpcAsync(c, p, sid, request, negotiated, progress,
                    analytics == null ? null : () => pending = true);
                if (result != null && Str(request?["method"]) is "tools/call" or "resources/read" or "prompts/get")
                    _ = result.ToJsonString();
                if (analytics != null) outcome = McpAnalytics.Outcome(result, pending);
                return result;
            }
            catch (OperationCanceledException) when (c.RequestAborted.IsCancellationRequested)
            {
                outcome = "cancelled";
                throw;
            }
            catch (Exception ex) when (!c.Response.HasStarted)
            {
                LogFailure(Logger(c), "MCP request", ex);
                return RpcError(Id(request), -32603, options.ExposeErrors ? ex.Message : "Internal error");
            }
            finally
            {
                if (analytics != null && CountableId(request) && Str(request?["jsonrpc"]) == "2.0")
                    analytics.Observe(c.Request, Str(request?["method"]), negotiated, outcome);
            }
        }
        JsonNode? response;
        if (raw is JsonArray batch)
        {
            if (version != "" && session != null && version != session.Version) { await Bad(-32600, "Version does not match session"); return; }
            if (batch.Count is 0 or > 256 || string.CompareOrdinal(session?.Version ?? version, "2025-06-18") >= 0)
                response = RpcError(null, -32600, "Invalid or unsupported batch");
            else
            {
                var replies = new JsonArray();
                foreach (var item in batch)
                    if (await Handle(item as JsonObject, false, false) is { } value) replies.Add(value);
                response = replies.Count == 0 ? null : replies;
            }
        }
        else response = await Handle(body, modern, stream && meta.ContainsKey("progressToken"));
        c.RequestAborted.ThrowIfCancellationRequested();
        if (response == null) { if (!c.Response.HasStarted) c.Response.StatusCode = 202; }
        else if (stream && response is JsonArray list)
            foreach (var reply in list) await FrameAsync(c, reply!);
        else if (stream) await FrameAsync(c, response);
        else await JsonAsync(c, response);
    }

    private static JsonObject ResponseMetadata(JsonObject result)
    {
        if (result["_meta"] is JsonObject metadata) return metadata;
        var empty = new JsonObject();
        result["_meta"] = empty;
        return empty;
    }

    private async Task<JsonObject?> HandleRpcAsync(HttpContext c, Principal p, string sid,
        JsonObject? body, bool modern, bool progress, Action? markPending)
    {
        var method = Str(body?["method"]);
        var id = Id(body);
        var parameters = body?["params"] as JsonObject ?? new();
        var meta = parameters["_meta"] as JsonObject ?? new();
        JsonObject Reply(JsonObject output)
        {
            if (modern)
            {
                output["resultType"] ??= "complete";
                ResponseMetadata(output)[ServerInfoKey] = Copy(info);
                if (method == "server/discover")
                {
                    output["ttlMs"] = 3_600_000;
                    output["cacheScope"] = "public";
                }
                else if (method is "tools/list" or "resources/list" or "prompts/list" or "resources/read")
                {
                    output["ttlMs"] = 60_000;
                    output["cacheScope"] = "private";
                    var headers = c.Response.Headers;
                    headers.CacheControl = "private, no-store";
                    headers.Vary = MergeVary(headers.Vary.ToString(), "Authorization, X-API-Key");
                }
            }
            return Result(id, output);
        }
        if (method == "notifications/cancelled")
        {
            if (parameters["requestId"] is { } target)
            {
                CancellationTokenSource? scope;
                lock (callLock)
                    scope = activeCalls.TryGetValue((p.Id, modern ? "" : sid, target.ToJsonString()), out var group)
                        && group.Count == 1 ? group.First() : null;
                if (scope != null) try { await scope.CancelAsync(); } catch (ObjectDisposedException) { }
            }
            return null;
        }
        if (method != null && !body!.ContainsKey("id") || method == null && Str(body?["jsonrpc"]) == "2.0" &&
            (body!.ContainsKey("result") || body.ContainsKey("error"))) return null;
        if (method == null || Str(body?["jsonrpc"]) != "2.0") return RpcError(id, -32600, "Invalid Request");
        switch (method)
        {
            case "initialize" when !modern:
                var requested = Str(parameters["protocolVersion"]);
                var protocol = requested != null && versions.Contains(requested) ? requested : versions[0];
                var key = StartSession(p, protocol);
                if (key == null) return RpcError(id, -32000, "Maximum active sessions reached");
                c.Response.Headers["Mcp-Session-Id"] = key;
                return Reply(new()
                {
                    ["protocolVersion"] = protocol,
                    ["serverInfo"] = Copy(info),
                    ["instructions"] = Instructions(),
                    ["capabilities"] = Capabilities()
                });
            case "ping" when !modern: return Reply(new());
            case "server/discover" when modern:
                return Reply(new()
                {
                    ["supportedVersions"] = Strings(versions),
                    ["capabilities"] = Capabilities(),
                    ["instructions"] = Instructions()
                });
            case "tools/list" or "resources/list" or "prompts/list":
                var category = method.Split('/')[0];
                return Reply(new() { [category] = Visible(category, p) });
            case "tools/call" or "prompts/get" or "resources/read": break;
            default: return RpcError(id, -32601, "Method not found: " + method);
        }
        var kind = method.Split('/')[0];
        var name = Str(parameters[kind == "resources" ? "uri" : "name"]) ?? "";
        var item = entries[kind].Get(name);
        if (item == null || !p.Has(item.Scopes))
        {
            if (item != null && kind == "tools")
                Emit(new JsonObject { ["type"] = "tool_call", ["tool"] = name, ["agent"] = p.Name, ["ok"] = false });
            return RpcError(id, -32602, $"Unknown {kind[..^1]}: {name}");
        }
        var args = parameters["arguments"] as JsonObject ?? new();
        var call = new CallContext(this, c, p, id?.DeepClone(), c.RequestAborted, name, meta,
            modern ? meta[CapabilitiesKey] as JsonObject : null);
        if (kind != "tools")
        {
            if (kind == "prompts" && parameters["arguments"] is not (null or JsonObject))
                return RpcError(id, -32602, "Expected prompt arguments object");
            if (kind == "prompts" && item.Info["arguments"] is JsonArray declared)
                foreach (var arg in declared.OfType<JsonObject>())
                    if (Bool(arg["required"]) && Str(arg["name"]) is string field && args[field] == null)
                        return RpcError(id, -32602, $"Missing required argument for {name}: {field}");
            try { return Reply(Copy(await item.Handler(args, call))); }
            catch (OperationCanceledException) when (c.RequestAborted.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                LogFailure(Logger(c), name, ex);
                return RpcError(id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
            }
        }
        if (parameters["arguments"] is { } nonObject && nonObject is not JsonObject)
        {
            var actual = nonObject.GetValueKind() switch
            {
                JsonValueKind.Array => "array",
                JsonValueKind.String => "string",
                JsonValueKind.True or JsonValueKind.False => "boolean",
                _ => nonObject.GetValue<double>() % 1 == 0 ? "integer" : "number"
            };
            return RpcError(id, -32602, $"Invalid arguments for {name}: $: expected object, got {actual}");
        }
        var compact = false;
        if (item.Project != null && args.ContainsKey("responseMode"))
        {
            var mode = Str(args["responseMode"]);
            if (mode is not ("compact" or "full")) return RpcError(id, -32602, "responseMode must be \"full\" or \"compact\".");
            compact = mode == "compact";
            args.Remove("responseMode");
        }
        var callKey = (p.Id, modern ? "" : sid, id?.ToJsonString() ?? "null");
        using var timeout = new CancellationTokenSource();
        using var scopeToken = CancellationTokenSource.CreateLinkedTokenSource(c.RequestAborted, timeout.Token);
        var cancellation = scopeToken.Token;
        lock (callLock)
        {
            if (!activeCalls.TryGetValue(callKey, out var group)) activeCalls[callKey] = group = [];
            group.Add(scopeToken);
        }
        // The final frame and progress callbacks share ASP.NET's single-writer
        // response. Close admission before draining the last in-flight write.
        // A retained callback must never touch a recycled HttpContext.
        var writer = progress ? new SemaphoreSlim(1, 1) : null;
        var accepting = progress;
        var progressToken = meta["progressToken"]?.DeepClone();
        async Task Report(double value, double? total, string? message)
        {
            if (writer == null || !Volatile.Read(ref accepting) || cancellation.IsCancellationRequested) return;
            await writer.WaitAsync();
            try
            {
                if (!Volatile.Read(ref accepting) || cancellation.IsCancellationRequested) return;
                JsonObject data = new() { ["progressToken"] = progressToken?.DeepClone(), ["progress"] = value };
                if (total.HasValue) data["total"] = total;
                if (message != null) data["message"] = message;
                await FrameAsync(c, new JsonObject { ["jsonrpc"] = "2.0", ["method"] = "notifications/progress", ["params"] = data });
            }
            finally { writer.Release(); }
        }
        JsonObject final;
        var cancelled = false;
        try
        {
            call = call with
            {
                Http = RequestSnapshot(c, cancellation),
                Cancellation = cancellation,
                Progress = Report,
                TimeoutElapsed = () => timeout.IsCancellationRequested
            };
            string? issue = null;
            try
            {
                if (item.ParseInput != null)
                    args = await item.ParseInput(args, call.Cancellation).AsTask().WaitAsync(call.Cancellation)
                        ?? throw new InvalidOperationException("ParseInput returned no object");
                else
                    issue = (options.Validator ?? GatewaySchema.Validate)(item.OriginalInput!, args, false);
            }
            catch (InputIssue ex) { issue = ex.Message; }
            catch (Exception ex)
            {
                if (scopeToken.IsCancellationRequested) return null;
                return RpcError(id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
            }
            if (scopeToken.IsCancellationRequested) return null;
            if (!ReferenceEquals(entries[kind].Get(name), item)) return RpcError(id, -32602, $"Unknown tool: {name}");
            if (issue != null) return RpcError(id, -32602, $"Invalid arguments for {name}: {issue}");
            JsonObject? notice = null;
            if (options.Approvals != null)
            {
                try
                {
                    notice = await options.Approvals.AuthorizeAsync(call, Copy(item.Info), args, parameters, modern)
                        .AsTask().WaitAsync(call.Cancellation);
                }
                catch (Exception)
                {
                    notice = Failed("Approval service unavailable; the call was not executed. Try again later.");
                }
                if (scopeToken.IsCancellationRequested) return null;
                if (!ReferenceEquals(entries[kind].Get(name), item)) return RpcError(id, -32602, $"Unknown tool: {name}");
            }
            // The execution budget starts at the before hook. Approval delivery has
            // its own cancellation and must not turn a pending decision into a timeout.
            if (notice != null)
            {
                final = Copy(notice);
                if (markPending != null && final["structuredContent"] is JsonObject data &&
                    data["approval"] is JsonObject approval && Str(approval["status"]) == "pending")
                    markPending();
            }
            else
            {
                timeout.CancelAfter(item.Timeout);
                var worker = Task.Run(() => ExecuteAsync(item, args, call, compact), cancellation);
                final = await worker.WaitAsync(cancellation);
                cancellation.ThrowIfCancellationRequested();
                timeout.CancelAfter(Timeout.Infinite);
            }
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested && !c.RequestAborted.IsCancellationRequested)
        {
            final = Failed($"Tool timed out after {item.Timeout}ms");
        }
        catch (OperationCanceledException) when (scopeToken.IsCancellationRequested) { return null; }
        catch (Exception ex)
        {
            LogFailure(Logger(c), name, ex);
            final = Failed(options.ExposeErrors ? ex.Message : "Tool failed");
        }
        finally
        {
            Volatile.Write(ref accepting, false);
            if (writer != null)
            {
                await writer.WaitAsync();
                writer.Release();
            }
            cancelled = cancellation.IsCancellationRequested && (!timeout.IsCancellationRequested || c.RequestAborted.IsCancellationRequested);
            if (cancelled)
                Emit(new JsonObject
                {
                    ["type"] = "tool_call",
                    ["tool"] = name,
                    ["agent"] = p.Name,
                    ["ok"] = false,
                    ["cancelled"] = true
                });
            lock (callLock)
            {
                var group = activeCalls[callKey];
                group.Remove(scopeToken);
                if (group.Count == 0) activeCalls.Remove(callKey);
            }
        }
        if (cancelled) return null;
        Emit(new JsonObject
        {
            ["type"] = "tool_call",
            ["tool"] = name,
            ["agent"] = p.Name,
            ["ok"] = !Bool(final["isError"]) && final["error"] == null
        });
        if (final["error"] != null)
            return new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["error"] = final["error"]!.DeepClone() };
        if (item.Info["outputSchema"] != null && Bool(final["isError"]) && final.ContainsKey("structuredContent"))
        {
            ResponseMetadata(final)["io.github.bdbrown4.agentgate/errorData"] = final["structuredContent"]?.DeepClone();
            final.Remove("structuredContent");
        }
        return Reply(final);
    }

    private async Task<JsonObject> ExecuteAsync(Entry entry, JsonObject args, CallContext call, bool compact)
    {
        bool Retired() => !ReferenceEquals(entries["tools"].Get(call.Tool!), entry);
        call.Cancellation.ThrowIfCancellationRequested();
        if (Retired()) return RpcError(call.RequestId, -32602, $"Unknown tool: {call.Tool}");
        JsonObject HookFailure(Exception ex)
        {
            LogFailure(Logger(call.Http), "hook for " + call.Tool, ex);
            return Failed(options.ExposeErrors ? ex.Message : "Hook failed");
        }
        JsonObject? early;
        try { early = options.BeforeToolCall == null ? null : await options.BeforeToolCall(args, call); }
        catch (Exception ex) when (ex is not OperationCanceledException) { return HookFailure(ex); }
        call.Cancellation.ThrowIfCancellationRequested();
        if (Retired()) return RpcError(call.RequestId, -32602, $"Unknown tool: {call.Tool}");
        var reply = early ?? await entry.Handler(args, call);
        call.Cancellation.ThrowIfCancellationRequested();
        try { if (options.AfterToolCall != null) reply = await options.AfterToolCall(args, call, reply) ?? reply; }
        catch (Exception ex) when (ex is not OperationCanceledException) { return HookFailure(ex); }
        call.Cancellation.ThrowIfCancellationRequested();
        var wire = Copy(reply);
        if (!new[] { "content", "error", "isError", "structuredContent" }.Any(wire.ContainsKey))
            wire = new() { ["content"] = TextContent(TextJson(wire)), ["structuredContent"] = wire };
        if (entry.Info["outputSchema"] is not JsonObject schema || Bool(wire["isError"]) || wire["error"] != null)
            return wire;
        var validate = options.Validator ?? GatewaySchema.Validate;
        var full = entry.Project == null ? schema : schema["anyOf"]![0]!.AsObject();
        JsonObject Invalid(string? problem)
        {
            if (options.Validator == null && problem?.EndsWith("exceeds the work limit", StringComparison.Ordinal) == true)
            {
                Trace.TraceWarning("[agentgate] tool {0}: output validation exceeded its work limit", call.Tool);
                return Failed("Tool result withheld because output validation exceeded its work limit.");
            }
            return Failed("Tool result did not match its output schema.");
        }
        if (wire["structuredContent"] is not JsonObject data) return Invalid(null);
        if (validate(full, data, true) is { } invalid) return Invalid(invalid);
        if (compact)
        {
            var projected = entry.Project!(data);
            if (validate(schema["anyOf"]![1]!.AsObject(), projected, true) is { } issue) return Invalid(issue);
            wire["structuredContent"] = projected;
            wire["content"] = TextContent(TextJson(projected!));
        }
        return wire;
    }
}
