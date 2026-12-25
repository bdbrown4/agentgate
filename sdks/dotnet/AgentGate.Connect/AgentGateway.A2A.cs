using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace AgentGate.Connect;

/// <summary>Configures both the 0.3 and 1.x wire contracts. Handlers receive 0.3 shapes.</summary>
public sealed record AgentOptions(bool Public = false, JsonObject? Provider = null, string? DocumentationUrl = null,
    JsonArray? Skills = null, string[]? Scopes = null, GatewayHandler? OnMessage = null,
    GatewayHandler? OnGetTask = null, GatewayHandler? OnCancelTask = null,
    Func<JsonObject, CallContext, IAsyncEnumerable<JsonObject>>? Stream = null,
    Func<JsonObject, string?>? TaskOwner = null, IAgentTaskStore? Store = null);

/// <summary>Throw to return an explicit error that is safe to show to the caller.</summary>
public sealed class AgentRequestException(int code, string message) : Exception(message)
{
    /// <summary>Public JSON-RPC code.</summary>
    public int Code { get; } = code;
}

/// <summary>Persist A2A tasks, including trusted ownership metadata.</summary>
public interface IAgentTaskStore
{
    /// <summary>Read an isolated copy, or null.</summary>
    ValueTask<JsonObject?> GetAsync(string id, CancellationToken cancellation);
    /// <summary>Save a complete task.</summary>
    ValueTask SetAsync(JsonObject task, CancellationToken cancellation);
}

/// <summary>Persist A2A task state and owner on any shared AgentGate store.</summary>
public sealed class StateTaskStore(IStateStore store, TimeSpan? ttl = null) : IAgentTaskStore
{
    /// <inheritdoc/>
    public async ValueTask<JsonObject?> GetAsync(string id, CancellationToken cancellation = default) =>
        await store.GetAsync("a2a:task:" + id, cancellation) as JsonObject;
    /// <inheritdoc/>
    public ValueTask SetAsync(JsonObject task, CancellationToken cancellation = default)
    {
        if (AgentGateway.Str(task["id"]) is not { Length: > 0 } id) throw new ArgumentException("Missing task id");
        return store.SetAsync("a2a:task:" + id, task, ttl, cancellation);
    }
}

/// <summary>Choose a text, data or dual reply before performing work.</summary>
public sealed record ReplyModes(bool Text, bool Data)
{
    /// <summary>True if the caller accepts at least one offered type.</summary>
    public bool Supported => Text || Data;
}

/// <summary>Reply helpers for either A2A protocol version.</summary>
public static class A2AReply
{
    /// <summary>Match media ranges after removing parameters.</summary>
    public static ReplyModes Modes(IEnumerable<string>? accepted = null)
    {
        var modes = (accepted ?? []).Select(m => m.Split(';')[0].Trim().ToLowerInvariant()).ToHashSet();
        var all = modes.Count == 0 || modes.Contains("*/*");
        return new(all || modes.Overlaps(["text/*", "text/plain"]), all || modes.Overlaps(["application/*", "application/json"]));
    }

    /// <summary>Return a public object as JSON text and/or data. A string is treated as a safe error message.</summary>
    public static JsonArray Parts(JsonNode value, IEnumerable<string>? accepted = null)
    {
        var modes = Modes(accepted);
        static JsonObject Text(string text) => new() { ["kind"] = "text", ["text"] = text };
        static JsonObject Data(JsonNode data) => new() { ["kind"] = "data", ["data"] = data.DeepClone() };
        if (value is JsonValue v && v.TryGetValue<string>(out var msg))
            return new(modes.Data && !modes.Text ? Data(new JsonObject { ["error"] = msg }) : Text(msg));
        if (!modes.Supported) return new(Text("Please request text/plain or application/json."));
        var parts = new JsonArray();
        if (modes.Text) parts.Add(Text(Arguments.StableStringify(value)));
        if (modes.Data) parts.Add(Data(value));
        return parts;
    }
}

/// <summary>Bounded in-process A2A task store.</summary>
public sealed class MemoryTaskStore(int limit = 1000) : IAgentTaskStore
{
    private readonly Dictionary<string, JsonObject> tasks = [];
    private readonly LinkedList<string> order = new();
    /// <inheritdoc/>
    public ValueTask<JsonObject?> GetAsync(string id, CancellationToken cancellation)
    {
        lock (tasks) return ValueTask.FromResult(tasks.TryGetValue(id, out var value) ? AgentGateway.Copy(value) : null);
    }
    /// <inheritdoc/>
    public ValueTask SetAsync(JsonObject task, CancellationToken cancellation)
    {
        lock (tasks)
        {
            var key = AgentGateway.Str(task["id"]) ?? throw new ArgumentException("Missing task id");
            if (limit <= 0) return ValueTask.CompletedTask;
            if (tasks.ContainsKey(key)) order.Remove(key);
            if (order.Count >= limit)
            {
                tasks.Remove(order.First!.Value);
                order.RemoveFirst();
            }
            order.AddLast(key);
            tasks[key] = AgentGateway.Copy(task);
            return ValueTask.CompletedTask;
        }
    }
}

public sealed partial class AgentGateway
{
    private readonly MemoryTaskStore memoryTasks = new();
    private readonly SemaphoreSlim taskMutex = new(1, 1);
    private readonly ConcurrentDictionary<string, CancellationTokenSource> tasksInFlight = [];
    private IAgentTaskStore Tasks => options.A2A!.Store ?? memoryTasks;
    private static bool ModernAgent(HttpContext c) =>
        Regex.IsMatch(c.Request.Headers["A2A-Version"].ToString().Trim(), "^0*[1-9]");

    /// <summary>Build an anonymous A2A agent card for the selected version.</summary>
    public JsonObject AgentCard(bool modern = false)
    {
        var a = options.A2A!;
        var skills = new JsonArray(Provider("skills").List().Cast<JsonNode>().ToArray());
        foreach (var skill in skills.OfType<JsonObject>())
            skill["tags"] ??= new JsonArray();
        var href = Absolute("/a2a");
        var card = new JsonObject
        {
            ["name"] = options.Name, ["version"] = "1.0.0",
            ["description"] = options.Description.Length == 0 ? options.Name + " agent endpoint." : options.Description,
            ["skills"] = skills, ["capabilities"] = new JsonObject { ["streaming"] = true, ["pushNotifications"] = false },
            ["defaultInputModes"] = Strings(["text/plain", "application/json"]),
            ["defaultOutputModes"] = Strings(["text/plain", "application/json"])
        };
        if (a.Provider != null) card["provider"] = Copy(a.Provider);
        if (a.DocumentationUrl != null) card["documentationUrl"] = a.DocumentationUrl;
        if (modern)
        {
            card["supportedInterfaces"] = new JsonArray(new[] { "1.0", "0.3" }.Select(v => new JsonObject
                { ["url"] = href, ["protocolBinding"] = "JSONRPC", ["protocolVersion"] = v }).ToArray<JsonNode>());
            foreach (var skill in skills.OfType<JsonObject>())
                foreach (var key in new[] { "examples", "inputModes", "outputModes", "securityRequirements" })
                    skill[key] ??= new JsonArray();
        }
        else { card["url"] = href; card["protocolVersion"] = "0.3.0"; }
        var security = modern ? "securityRequirements" : "security";
        if (keys.Count > 0)
        {
            JsonObject api = new() { ["type"] = "apiKey", ["in"] = "header", ["name"] = modern ? "X-API-Key" : "Authorization" };
            if (!modern) api["description"] = "Bearer <api key>";
            card["securitySchemes"] = new JsonObject { ["apiKey"] = api, ["bearer"] = new JsonObject { ["type"] = "http", ["scheme"] = "bearer" } };
            card[security] = new JsonArray(new JsonObject { ["apiKey"] = new JsonArray() }, new JsonObject { ["bearer"] = new JsonArray() });
        }
        else if (a.Public && !options.Required && a.Scopes!.Length == 0)
        {
            card["securitySchemes"] = new JsonObject();
            card[security] = new JsonArray();
        }
        return card;
    }

    internal static JsonObject ReadMessage(JsonObject message)
    {
        var value = Copy(message);
        if (Str(value["role"]) is "ROLE_USER" or "ROLE_AGENT") value["role"] = Str(value["role"]) == "ROLE_USER" ? "user" : "agent";
        foreach (var part in value["parts"]!.AsArray().OfType<JsonObject>())
        {
            if (part["text"] != null) part["kind"] = "text";
            else if (part.ContainsKey("data")) part["kind"] = "data";
            else if (part["url"] != null || part["raw"] != null)
            {
                part["kind"] = "file";
                part["file"] = part["url"] != null ? new JsonObject { ["uri"] = Str(part["url"]) }
                    : new JsonObject { ["bytes"] = Str(part["raw"]) };
                part.Remove("url");
                part.Remove("raw");
            }
        }
        foreach (var k in new[] { "referenceTaskIds", "extensions" }) if (value[k] is JsonArray { Count: 0 }) value.Remove(k);
        return value;
    }

    internal static JsonObject ModernEvent(JsonObject item)
    {
        var v = Copy(item);
        v.Remove("kind");
        if (Str(v["role"]) is "user" or "agent") v["role"] = Str(v["role"]) == "user" ? "ROLE_USER" : "ROLE_AGENT";
        if (v["parts"] is JsonArray parts)
            foreach (var p in parts.OfType<JsonObject>())
            {
                p.Remove("kind");
                if (p["file"] is not JsonObject file) continue;
                if (file["uri"] != null) p["url"] = Str(file["uri"]);
                else p["raw"] = Str(file["bytes"]);
                p.Remove("file");
            }
        if (v["status"] is JsonObject status)
        {
            if (Str(status["state"]) is { } state && !state.StartsWith("TASK_STATE_", StringComparison.Ordinal))
                status["state"] = "TASK_STATE_" + state.Replace('-', '_').ToUpperInvariant();
            if (status["message"] is JsonObject m) status["message"] = ModernEvent(m);
        }
        foreach (var k in new[] { "history", "artifacts" })
            if (v[k] is JsonArray children) v[k] = new JsonArray(children.OfType<JsonObject>().Select(ModernEvent).ToArray<JsonNode>());
        if (v["artifact"] is JsonObject artifact)
        {
            v["artifact"] = ModernEvent(artifact);
            v["append"] ??= false;
            v["lastChunk"] ??= false;
        }
        if (Str(item["kind"]) == "status-update") v["final"] ??= false;
        return v;
    }

    private bool Owns(JsonObject task, Principal p)
    {
        var owner = options.A2A!.TaskOwner is { } fn ? fn(task) : Str(task["metadata"]?["owner"]);
        return p.Anonymous ? owner is null or "anon" or "anonymous" || owner.StartsWith("anon:", StringComparison.Ordinal) : owner == p.Id;
    }

    private static AgentRequestException Missing(string id) => new(-32001, "Task not found: " + id);

    private async Task PersistAsync(JsonObject item, CallContext call)
    {
        var kind = Str(item["kind"]);
        if (kind is not ("task" or "status-update" or "artifact-update") ||
            Str(item[kind == "task" ? "id" : "taskId"]) is not { } key) return;
        await taskMutex.WaitAsync(call.Cancellation);
        try
        {
            var task = await Tasks.GetAsync(key, call.Cancellation);
            if (task != null && !Owns(task, call.Principal)) throw Missing(key);
            if (kind == "task")
            {
                var saved = task?["metadata"] as JsonObject;
                task = Copy(item);
                var meta = task["metadata"] as JsonObject ?? new();
                if (saved != null)
                    foreach (var (k, v) in saved) if (!meta.ContainsKey(k) || k == "owner") meta[k] = v?.DeepClone();
                meta["owner"] = Str(saved?["owner"]) ?? call.Principal.Id;
                task["metadata"] ??= meta;
            }
            else if (task == null) return;
            else if (kind == "status-update") task["status"] = item["status"]?.DeepClone();
            else
            {
                task["artifacts"] ??= new JsonArray();
                task["artifacts"]!.AsArray().Add(item["artifact"]?.DeepClone());
            }
            await Tasks.SetAsync(task, call.Cancellation);
        }
        finally { taskMutex.Release(); }
    }

    private async Task<JsonObject> TaskRequestAsync(JsonObject parameters, CallContext call, bool cancel)
    {
        var id = Str(parameters["id"]) ?? throw new AgentRequestException(-32602, "Invalid params: id is required");
        var task = await Tasks.GetAsync(id, call.Cancellation);
        if (task != null && !Owns(task, call.Principal)) throw Missing(id);
        var handler = cancel ? options.A2A!.OnCancelTask : options.A2A!.OnGetTask;
        if (handler != null && await handler(parameters, call) is { } found && !ReferenceEquals(found, Federation.UseLocalTask))
        {
            if (!Owns(found, call.Principal) && !(task != null && options.A2A.TaskOwner == null &&
                Str(found["id"]) == id && found["metadata"]?["owner"] == null)) throw Missing(id);
            if (cancel && tasksInFlight.TryGetValue(id, out var other)) await other.CancelAsync();
            return found;
        }
        if (task == null) throw Missing(id);
        if (cancel)
        {
            await taskMutex.WaitAsync(call.Cancellation);
            try
            {
                task = await Tasks.GetAsync(id, call.Cancellation);
                if (task == null || !Owns(task, call.Principal)) throw Missing(id);
                var status = task["status"]!.AsObject();
                if (Str(status["state"]) is "completed" or "canceled" or "failed" or "rejected")
                    throw new AgentRequestException(-32002, "Task cannot be canceled");
                if (tasksInFlight.TryGetValue(id, out var active)) active.Cancel();
                status["state"] = "canceled";
                status["timestamp"] = DateTimeOffset.UtcNow.ToString("O");
                await Tasks.SetAsync(task, call.Cancellation);
            }
            finally { taskMutex.Release(); }
        }
        else if (task["history"] is JsonArray history && parameters["historyLength"] is JsonValue value &&
                 value.TryGetValue<int>(out var n))
        {
            if (n <= 0) task.Remove("history");
            else task["history"] = new JsonArray(history.TakeLast(n).Select(v => v?.DeepClone()).ToArray());
        }
        return task;
    }

    private async Task A2AAsync(HttpContext c, Principal caller)
    {
        var a = options.A2A!;
        var modern = ModernAgent(c);
        JsonObject? body;
        try { body = await JsonNode.ParseAsync(c.Request.Body, cancellationToken: c.RequestAborted) as JsonObject; }
        catch (JsonException) { await JsonAsync(c, RpcError(null, -32700, "Parse error")); return; }
        var id = Id(body);
        if (Str(body?["jsonrpc"]) != "2.0" || Str(body?["method"]) is not { } method)
        {
            await JsonAsync(c, RpcError(id, -32600, "Invalid Request"));
            return;
        }
        if (modern) method = method switch
        {
            "SendMessage" => "message/send", "SendStreamingMessage" => "message/stream",
            "GetTask" => "tasks/get", "CancelTask" => "tasks/cancel", _ => method
        };
        var parameters = body!["params"] as JsonObject ?? new();
        using var scope = CancellationTokenSource.CreateLinkedTokenSource(c.RequestAborted);
        var call = new CallContext(this, c, caller, id?.DeepClone(), scope.Token);
        var streaming = false;
        string? activeId = null;
        async Task Send(JsonObject item)
        {
            await PersistAsync(item, call);
            var key = Str(item["kind"]) switch
            {
                "task" => "task", "status-update" => "statusUpdate", "artifact-update" => "artifactUpdate", _ => "message"
            };
            var payload = Result(id, modern ? new JsonObject { [key] = ModernEvent(item) } : Copy(item));
            if (streaming) await FrameAsync(c, payload);
            else await JsonAsync(c, payload);
        }
        try
        {
            if (method is "tasks/get" or "tasks/cancel")
            {
                var task = await TaskRequestAsync(parameters, call, method == "tasks/cancel");
                await JsonAsync(c, Result(id, modern ? ModernEvent(task) : Copy(task)));
                return;
            }
            if (method is not ("message/send" or "message/stream")) throw new AgentRequestException(-32601, "Method not found: " + method);
            if (a.OnMessage == null && (method != "message/stream" || a.Stream == null))
                throw new AgentRequestException(-32004, "Method not supported: " + method);
            if (!caller.Has(a.Scopes!)) throw new AgentRequestException(-32600, "Insufficient scope for " + method);
            if (parameters["message"] is not JsonObject message || message["parts"] is not JsonArray)
                throw new AgentRequestException(-32602, "Invalid params: message.parts is required");
            if (parameters.ContainsKey("configuration") && !(modern && parameters["configuration"] == null))
            {
                if (parameters["configuration"] is not JsonObject configuration)
                    throw new AgentRequestException(-32602, "Invalid configuration");
                if (configuration.ContainsKey("acceptedOutputModes") && !(modern && configuration["acceptedOutputModes"] == null))
                {
                    if (configuration["acceptedOutputModes"] is not JsonArray modes || modes.Any(m => string.IsNullOrWhiteSpace(Str(m))))
                        throw new AgentRequestException(-32602, "Invalid output modes");
                    call = call with { AcceptedOutputModes = modes };
                }
            }
            if (Str(message["taskId"]) is { } tid)
            {
                var saved = await Tasks.GetAsync(tid, scope.Token);
                if (saved != null && !Owns(saved, caller)) throw Missing(tid);
                activeId = tid;
                tasksInFlight[tid] = scope;
            }
            if (modern) message = ReadMessage(message);
            if (method == "message/stream" && a.Stream != null)
            {
                streaming = true;
                StreamHeaders(c);
                await foreach (var item in a.Stream(message, call).WithCancellation(scope.Token)) await Send(item);
            }
            else
            {
                var reply = await a.OnMessage!(message, call);
                streaming = method == "message/stream";
                await Send(reply);
            }
            Emit(new JsonObject { ["type"] = "a2a_message", ["agent"] = caller.Name, ["ok"] = true });
        }
        catch (Exception ex) when (!scope.IsCancellationRequested)
        {
            var err = ex is AgentRequestException known ? RpcError(id, known.Code, known.Message)
                : RpcError(id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
            if (streaming) await FrameAsync(c, err);
            else await JsonAsync(c, err);
        }
        finally
        {
            if (activeId != null) tasksInFlight.TryRemove(new KeyValuePair<string, CancellationTokenSource>(activeId, scope));
        }
    }
}
