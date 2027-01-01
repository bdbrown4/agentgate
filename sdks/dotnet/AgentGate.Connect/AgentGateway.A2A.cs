using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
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
    Func<JsonObject, string?>? TaskOwner = null, IAgentTaskStore? Store = null)
{
    // Only MountAgents installs a binding-aware resolver for opaque task IDs.
    internal bool DelegatedTasks { get; init; }
}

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
public sealed class StateTaskStore(IStateStore store, TimeSpan? ttl = null) : IAtomicAgentTaskStore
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
    /// <inheritdoc/>
    public ValueTask<bool> CompareAndSetAsync(string id, JsonObject? expected, JsonObject task,
        CancellationToken cancellation = default)
    {
        if (id.Length == 0 || AgentGateway.Str(task["id"]) != id) throw new ArgumentException("Invalid task id.");
        return expected == null
            ? store.AddAsync("a2a:task:" + id, task, ttl, cancellation)
            : store.CompareAndSetAsync("a2a:task:" + id, expected, task, ttl, cancellation);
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
    private readonly Dictionary<string, HashSet<AgentRun>> tasksInFlight = [];
    private IAgentTaskStore Tasks => options.A2A!.Store ?? memoryTasks;
    private static int AgentMajor(HttpContext c)
    {
        var version = c.Request.Headers["A2A-Version"].ToString().Trim();
        if (version.Length == 0) return 0;
        return Regex.IsMatch(version, @"\A0*[01](?:\.[0-9]+){0,2}\z", RegexOptions.NonBacktracking)
            ? version.AsSpan().TrimStart('0') is ['1', ..] ? 1 : 0
            : -1;
    }
    private static bool ModernAgent(HttpContext c) => AgentMajor(c) == 1;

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
            ["name"] = options.Name,
            ["version"] = "1.0.0",
            ["description"] = options.Description.Length == 0 ? options.Name + " agent endpoint." : options.Description,
            ["skills"] = skills,
            ["capabilities"] = new JsonObject { ["streaming"] = true, ["pushNotifications"] = false },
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
        if (keys.Count > 0 && modern)
        {
            card["securitySchemes"] = new JsonObject
            {
                ["apiKey"] = new JsonObject
                {
                    ["apiKeySecurityScheme"] = new JsonObject
                    { ["name"] = "X-API-Key", ["location"] = "header" }
                },
                ["bearer"] = new JsonObject { ["httpAuthSecurityScheme"] = new JsonObject { ["scheme"] = "bearer" } }
            };
            static JsonObject Requirement(string key) => new()
            {
                ["schemes"] = new JsonObject { [key] = new JsonObject { ["list"] = new JsonArray() } }
            };
            card[security] = new JsonArray(Requirement("apiKey"), Requirement("bearer"));
        }
        else if (keys.Count > 0)
        {
            JsonObject api = new() { ["type"] = "apiKey", ["in"] = "header", ["name"] = "Authorization" };
            api["description"] = "Bearer <api key>";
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
                if (part.Remove("filename", out var name)) part["file"]!["name"] = name;
                if (part.Remove("mediaType", out var type)) part["file"]!["mimeType"] = type;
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
                if (file["name"] != null) p["filename"] = Str(file["name"]);
                if (file["mimeType"] != null) p["mediaType"] = Str(file["mimeType"]);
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

    private sealed class AgentRun(Principal owner, CancellationTokenSource work)
    {
        internal Principal Owner => owner;
        internal CancellationTokenSource Work => work;
        internal readonly HashSet<string> Ids = [];
        internal readonly CancellationTokenSource Monitor = new();
        internal readonly List<Task> Pollers = [];
        internal JsonObject? Canceled;
    }

    private bool Owns(JsonObject task, Principal p)
    {
        var owner = options.A2A!.TaskOwner is { } fn ? fn(task) : Str(task["metadata"]?["owner"]);
        if (Str(task["metadata"]?["tenant"]) != p.Tenant) return false;
        return p.Anonymous ? owner is null or "anon" or "anonymous" || owner.StartsWith("anon:", StringComparison.Ordinal)
            : owner == p.Id;
    }

    private static AgentRequestException Missing() => new(-32001, "Task not found");
    private static bool Terminal(JsonObject? task) =>
        Str(task?["status"]?["state"]) is "completed" or "canceled" or "failed" or "rejected";

    private static void TrimHistory(JsonObject task, JsonObject? config)
    {
        if (task["history"] is not JsonArray history || config?["historyLength"] is not JsonValue v ||
            !v.TryGetValue<int>(out var length)) return;
        if (length <= 0) task.Remove("history");
        else if (length < history.Count)
            task["history"] = new JsonArray(history.TakeLast(length).Select(x => x?.DeepClone()).ToArray());
    }

    private void Track(string id, AgentRun run)
    {
        if (!run.Ids.Add(id)) return;
        lock (tasksInFlight)
        {
            if (!tasksInFlight.TryGetValue(id, out var active)) tasksInFlight[id] = active = [];
            active.Add(run);
        }
        if (Tasks is IAtomicAgentTaskStore)
            run.Pollers.Add(WatchCancellationAsync(id, run));
    }

    private async Task UntrackAsync(AgentRun run)
    {
        lock (tasksInFlight)
        {
            foreach (var id in run.Ids)
                if (tasksInFlight.TryGetValue(id, out var active) && active.Remove(run) && active.Count == 0)
                    tasksInFlight.Remove(id);
        }
        await run.Monitor.CancelAsync();
        await Task.WhenAll(run.Pollers);
        run.Monitor.Dispose();
    }

    // A separate worker can accept tasks/cancel. A long-running handler must
    // see that decision even if it has no further progress events to publish.
    private async Task WatchCancellationAsync(string id, AgentRun run)
    {
        var token = run.Monitor.Token;
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(500, token);
                var saved = await Tasks.GetAsync(id, token).AsTask().WaitAsync(token);
                if (saved != null && Terminal(saved) && Owns(saved, run.Owner))
                {
                    if (Str(saved["status"]?["state"]) == "canceled") await StopAsync(run, saved);
                    return;
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception ex) { LogFailure(null, "A2A cancellation watch", ex); }
        }
    }

    private static async Task StopAsync(AgentRun run, JsonObject canceled)
    {
        if (Interlocked.CompareExchange(ref run.Canceled, Copy(canceled), null) != null) return;
        try { await run.Work.CancelAsync(); }
        catch (ObjectDisposedException) { }
        catch (Exception ex) { LogFailure(null, "A2A cancellation callback", ex); }
    }

    private async Task NotifyCanceledAsync(string id, JsonObject canceled)
    {
        AgentRun[] active;
        lock (tasksInFlight)
            active = tasksInFlight.TryGetValue(id, out var set) ? [.. set] : [];
        await Task.WhenAll(active.Where(x => Owns(canceled, x.Owner)).Select(x => StopAsync(x, canceled)));
    }

    private static void ApplyArtifact(JsonObject task, JsonObject item)
    {
        if (item["artifact"] is not JsonObject artifact) throw new InvalidOperationException("Missing artifact.");
        task["artifacts"] ??= new JsonArray();
        var artifacts = task["artifacts"]!.AsArray();
        if (Str(artifact["artifactId"]) is { } id)
        {
            for (var i = 0; i < artifacts.Count; i++)
            {
                if (artifacts[i] is not JsonObject current || Str(current["artifactId"]) != id) continue;
                if (!Bool(item["append"])) artifacts[i] = Copy(artifact);
                else if (artifact["parts"] is JsonArray parts)
                {
                    current["parts"] ??= new JsonArray();
                    foreach (var part in parts) current["parts"]!.AsArray().Add(part?.DeepClone());
                }
                return;
            }
        }
        artifacts.Add(Copy(artifact));
    }

    private async Task<JsonObject?> PersistAsync(JsonObject item, CallContext call, AgentRun run)
    {
        var kind = Str(item["kind"]);
        if (kind is not ("task" or "status-update" or "artifact-update") ||
            Str(item[kind == "task" ? "id" : "taskId"]) is not { Length: > 0 } key) return null;
        Track(key, run);
        JsonObject? terminal = null;
        await AgentTaskUpdates.UpdateAsync(Tasks, key, task =>
        {
            if (task != null && !Owns(task, call.Principal)) throw Missing();
            if (Terminal(task)) { terminal = task; return null; }
            if (kind == "task")
            {
                var saved = task?["metadata"] as JsonObject;
                var next = Copy(item);
                if (!next.ContainsKey("artifacts") && task?["artifacts"] is JsonArray prior)
                    next["artifacts"] = prior.DeepClone();
                if (next["metadata"] is not JsonObject) next["metadata"] = new JsonObject();
                var meta = next["metadata"]!.AsObject();
                if (saved != null)
                    foreach (var (k, v) in saved) if (!meta.ContainsKey(k)) meta[k] = v?.DeepClone();
                meta["owner"] = Str(saved?["owner"]) ?? call.Principal.Id;
                if (call.Principal.Tenant != null) meta["tenant"] = call.Principal.Tenant;
                else meta.Remove("tenant");
                return next;
            }
            if (task == null) return null;
            if (kind == "status-update") task["status"] = item["status"]?.DeepClone();
            else ApplyArtifact(task, item);
            return task;
        }, call.Cancellation);
        return terminal;
    }

    private async Task<JsonObject> TaskRequestAsync(JsonObject parameters, CallContext call, bool cancel)
    {
        var id = Str(parameters["id"]) ?? throw new AgentRequestException(-32602, "Invalid params: id is required");
        var handlers = options.A2A!;
        bool delegated = Federation.IsDelegatedTask(id);
        if (delegated && !handlers.DelegatedTasks) throw Missing();
        var task = await Tasks.GetAsync(id, call.Cancellation);
        if (task != null && !Owns(task, call.Principal)) throw Missing();
        static AgentRequestException TooLate() => new(-32002, "Task cannot be canceled");

        // A completed task remains immutable, but its delegated scope, endpoint,
        // owner and tenant must still match. Only a read may recheck that access.
        var finished = Terminal(task);
        var handler = cancel && !finished ? handlers.OnCancelTask : handlers.OnGetTask;
        JsonObject? remote = null;
        if (handler != null)
        {
            var found = await handler(parameters, call) ?? throw Missing();
            if (!ReferenceEquals(found, Federation.UseLocalTask))
            {
                if (Str(found["id"]) != id || found["metadata"] is not (null or JsonObject)) throw Missing();
                var meta = found["metadata"] as JsonObject;
                var bound = task != null && handlers.TaskOwner == null &&
                    meta?.ContainsKey("owner") != true && meta?.ContainsKey("tenant") != true;
                if (!bound && !Owns(found, call.Principal)) throw Missing();
                if (finished) return cancel ? throw TooLate() : task!;

                var answer = Copy(found);
                if (bound && task!["metadata"] is JsonObject stored)
                {
                    if (answer["metadata"] == null) answer["metadata"] = stored.DeepClone();
                    else
                        foreach (var field in new[] { "owner", "tenant" })
                            if (stored.ContainsKey(field)) answer["metadata"]![field] = stored[field]?.DeepClone();
                }
                if (!cancel || Str(answer["status"]?["state"]) != "canceled") return answer;
                remote = answer;
            }
            else if (delegated) throw Missing();
        }
        else if (delegated) throw Missing();

        if (!cancel) return task ?? throw Missing();
        if (finished) throw TooLate();

        // Publish the decision before notifying handlers. Preserve the saved
        // task's ownership and history even if the peer returns only a status.
        var canceled = await AgentTaskUpdates.UpdateAsync(Tasks, id, current =>
        {
            if (current == null)
                return remote != null && Owns(remote, call.Principal) ? remote : throw Missing();
            if (!Owns(current, call.Principal)) throw Missing();
            if (Terminal(current)) throw TooLate();
            if (remote != null) current["status"] = remote["status"]!.DeepClone();
            else
            {
                var status = current["status"]!.AsObject();
                status["state"] = "canceled";
                status["timestamp"] = DateTimeOffset.UtcNow.ToString("O");
            }
            return current;
        }, call.Cancellation) ?? throw Missing();
        await NotifyCanceledAsync(id, canceled);
        return canceled;
    }

    private async Task A2AAsync(HttpContext c, Principal caller)
    {
        var a = options.A2A!;
        var version = AgentMajor(c);
        var modern = version == 1;
        JsonObject? body;
        try { body = await ReadJsonAsync(c.Request.Body, c.RequestAborted) as JsonObject; }
        catch (JsonException) { await JsonAsync(c, RpcError(null, -32700, "Parse error")); return; }
        var id = Id(body);
        if (version < 0)
        {
            await JsonAsync(c, RpcError(id, -32009, "Unsupported A2A version"));
            return;
        }
        if (Str(body?["jsonrpc"]) != "2.0" || Str(body?["method"]) is not { } method)
        {
            await JsonAsync(c, RpcError(id, -32600, "Invalid Request"));
            return;
        }
        if (modern) method = method switch
        {
            "SendMessage" => "message/send",
            "SendStreamingMessage" => "message/stream",
            "GetTask" => "tasks/get",
            "CancelTask" => "tasks/cancel",
            _ => method
        };
        var parameters = body!["params"] as JsonObject ?? new();
        var config = parameters["configuration"] as JsonObject;
        var stopping = c.RequestServices?.GetService<IHostApplicationLifetime>()?.ApplicationStopping ?? default;
        using var scope = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        var run = new AgentRun(caller, scope);
        var call = new CallContext(this, c, caller, id?.DeepClone(), c.RequestAborted);
        var streaming = false;
        var disconnected = false;
        var terminalSent = false;

        async Task Write(JsonObject payload)
        {
            if (disconnected || c.RequestAborted.IsCancellationRequested) return;
            try
            {
                if (streaming) await FrameAsync(c, payload);
                else await JsonAsync(c, payload);
            }
            catch (Exception ex) when (ex is IOException || c.RequestAborted.IsCancellationRequested)
            {
                disconnected = true;
            }
        }

        async Task Reply(JsonObject item)
        {
            var key = Str(item["kind"]) switch
            {
                "task" => "task",
                "status-update" => "statusUpdate",
                "artifact-update" => "artifactUpdate",
                _ => "message"
            };
            var result = modern ? ModernEvent(item) : Copy(item);
            if (key == "task") TrimHistory(result, config);
            await Write(Result(id, modern ? new JsonObject { [key] = result } : result));
        }

        async Task Send(JsonObject item)
        {
            scope.Token.ThrowIfCancellationRequested();
            var prior = await PersistAsync(item, call, run);
            scope.Token.ThrowIfCancellationRequested();
            terminalSent = prior != null || Terminal(item);
            await Reply(prior ?? item);
        }

        try
        {
            if (method is "tasks/get" or "tasks/cancel")
            {
                if (!caller.Has(a.Scopes!)) throw Missing();
                var task = await TaskRequestAsync(parameters, call, method == "tasks/cancel");
                var reply = modern ? ModernEvent(task) : Copy(task);
                TrimHistory(reply, parameters);
                await Write(Result(id, reply));
                return;
            }
            if (method is not ("message/send" or "message/stream")) throw new AgentRequestException(-32601, "Method not found: " + method);
            if (!a.DelegatedTasks && parameters["message"] is JsonObject continuation &&
                Federation.IsDelegatedTask(Str(continuation["taskId"]))) throw Missing();
            if (a.OnMessage == null && (method != "message/stream" || a.Stream == null))
                throw new AgentRequestException(-32004, "Method not supported: " + method);
            if (!caller.Has(a.Scopes!)) throw new AgentRequestException(-32600, "Insufficient scope for " + method);
            if (parameters["message"] is not JsonObject message || message["parts"] is not JsonArray)
                throw new AgentRequestException(-32602, "Invalid params: message.parts is required");
            if (parameters.ContainsKey("configuration") && !(modern && parameters["configuration"] == null))
            {
                if (config == null) throw new AgentRequestException(-32602, "Invalid configuration");
                if (config.ContainsKey("acceptedOutputModes") && !(modern && config["acceptedOutputModes"] == null))
                {
                    if (config["acceptedOutputModes"] is not JsonArray modes || modes.Any(m => string.IsNullOrWhiteSpace(Str(m))))
                        throw new AgentRequestException(-32602, "Invalid output modes");
                    call = call with { AcceptedOutputModes = modes };
                }
            }
            if (message.ContainsKey("taskId") && !(modern && message["taskId"] == null))
            {
                if (Str(message["taskId"]) is not { Length: > 0 } tid)
                    throw new AgentRequestException(-32602, "Invalid task id");
                var prior = await TaskRequestAsync(new JsonObject { ["id"] = tid }, call, false);
                if (Terminal(prior)) throw new AgentRequestException(-32004, "A completed task cannot be continued.");
                Track(tid, run);
                // Cover a cancellation racing the initial lookup and local registration.
                if (await Tasks.GetAsync(tid, c.RequestAborted) is { } saved && (!Owns(saved, caller) || Terminal(saved)))
                {
                    if (!Owns(saved, caller)) throw Missing();
                    throw new AgentRequestException(-32004, "A completed task cannot be continued.");
                }
            }
            c.RequestAborted.ThrowIfCancellationRequested();
            // A client disconnect closes this response, not the work behind a task.
            // Only explicit cancellation or shutdown should stop persisting the result.
            call = call with { Http = RequestSnapshot(c, scope.Token), Cancellation = scope.Token };
            if (modern) message = ReadMessage(message);
            streaming = method == "message/stream";
            if (streaming && a.Stream != null)
            {
                StreamHeaders(c);
                await foreach (var item in a.Stream(message, call).WithCancellation(scope.Token))
                {
                    await Send(item);
                    if (terminalSent) break;
                }
                if (!terminalSent && Volatile.Read(ref run.Canceled) is { } stopped) await Reply(stopped);
            }
            else await Send(await a.OnMessage!(message, call));
            Emit(new JsonObject { ["type"] = "a2a_message", ["agent"] = caller.Name, ["ok"] = true });
        }
        catch (Exception) when (Volatile.Read(ref run.Canceled) != null)
        {
            if (!terminalSent) await Reply(run.Canceled!);
        }
        catch (Exception ex) when (!scope.IsCancellationRequested)
        {
            if (ex is not AgentRequestException) LogFailure(Logger(c), "A2A", ex);
            var err = ex is AgentRequestException known ? RpcError(id, known.Code, known.Message)
                : RpcError(id, -32603, options.ExposeErrors ? ex.Message : "Internal error");
            await Write(err);
        }
        finally { await UntrackAsync(run); }
    }
}
