using System.Text.Json.Nodes;
using static AgentGate.Connect.AgentGateway;

namespace AgentGate.Connect;

public static partial class Federation
{
    private const string Selector = "agentgate.skill", TaskPrefix = "agf-task-", ContextPrefix = "agf-context-";
    internal static readonly JsonObject UseLocalTask = new();
    internal static bool IsDelegatedTask(string? id) => id?.StartsWith(TaskPrefix, StringComparison.Ordinal) == true;
    private static AgentRequestException MissingBinding() => new(-32001, "Task or context not found.");

    internal sealed partial class Peer
    {
        internal async Task DiscoverSkillsAsync(CancellationToken token)
        {
            var card = (await ExchangeAsync("card", null, new() { ["a2a-version"] = Version }, token)).Result!;
            var items = card["skills"] as JsonArray ?? throw Invalid();
            foreach (var key in ((FederatedA2A)Spec).Skills)
            {
                var selected = items.OfType<JsonObject>().Single(v => Str(v["id"]) == key);
                var name = CleanMetadata(Str(selected["name"]) ?? throw Invalid(), 256);
                var description = CleanMetadata(Str(selected["description"]) ?? throw Invalid());
                var id = Prefix + key;
                var tags = (selected["tags"] as JsonArray ?? []).Take(32).Select(t => CleanMetadata(Str(t) ?? "", 128)).Where(t => t.Length > 0);
                Skills.Add(new()
                {
                    ["id"] = id,
                    ["name"] = name == "" ? id : name,
                    ["tags"] = Strings(tags),
                    ["description"] = "Set message.metadata[\"agentgate.skill\"] to " + Doctor.Canonical(id, "data") + ". " + description
                });
            }
            var match = card["supportedInterfaces"] as JsonArray;
            var advertised = match?.OfType<JsonObject>().Any(item => Str(item["protocolBinding"]) == "JSONRPC" &&
                Str(item["url"]) == Spec.Url && Str(item["protocolVersion"]) == Version) == true;
            VersionSeen(advertised ? Version : Str(card["protocolVersion"]), Str(card["version"]));
            Contracts(Skills);
        }
    }

    private static JsonObject AgentReply(JsonObject message, bool modern, string? task, string? context)
    {
        var v = modern ? ReadMessage(message) : message;
        Check(Str(v["role"]) is "agent" or "user" && v["parts"] is JsonArray { Count: > 0 } parts &&
            parts.All(x => Str(x?["kind"]) != null) && (!v.ContainsKey("messageId") || Str(v["messageId"]) != null));
        var reply = new JsonObject
        {
            ["kind"] = "message",
            ["role"] = Str(v["role"]),
            ["messageId"] = Str(v["messageId"]) ?? Guid.NewGuid().ToString(),
            ["parts"] = v["parts"]!.DeepClone()
        };
        if (task != null) reply["taskId"] = task;
        if (context != null) reply["contextId"] = context;
        return reply;
    }
    private static JsonObject TaskReply(JsonObject raw, bool modern, string task, string? context)
    {
        var status = raw["status"]?.AsObject() ?? throw Invalid();
        var state = Str(status["state"]) ?? throw Invalid();
        if (modern) state = (state.StartsWith("TASK_STATE_", StringComparison.Ordinal) ? state[11..] : state).ToLowerInvariant().Replace('_', '-');
        Check(state is "submitted" or "working" or "completed" or "failed" or "canceled" or "input-required" or "rejected" or "auth-required" or "unknown");
        JsonObject converted = new() { ["state"] = state };
        if (status["timestamp"] != null) converted["timestamp"] = Str(status["timestamp"]);
        if (status["message"] != null) converted["message"] = AgentReply(status["message"]!.AsObject(), modern, task, context);
        JsonObject result = new() { ["kind"] = "task", ["id"] = task, ["status"] = converted };
        if (context != null) result["contextId"] = context;
        if (raw["history"] != null)
            result["history"] = new JsonArray(raw["history"]!.AsArray().Select(v => (JsonNode)AgentReply(v!.AsObject(), modern, task, context)).ToArray());
        if (raw["artifacts"] != null)
        {
            JsonArray artifacts = [];
            foreach (var entry in raw["artifacts"]!.AsArray())
            {
                var source = modern ? ReadMessage(entry!.AsObject()) : entry!.AsObject();
                JsonObject artifact = new();
                foreach (var k in new[] { "name", "description", "artifactId", "parts" }) if (source.ContainsKey(k)) artifact[k] = source[k]?.DeepClone();
                artifacts.Add(artifact);
            }
            result["artifacts"] = artifacts;
        }
        return result;
    }

    private static AgentOptions MountAgents(AgentOptions local, Peer[] peers, IStateStore store)
    {
        string[] scopes = [.. local.Scopes ?? []];
        Dictionary<string, Peer> routes = new(StringComparer.Ordinal);
        var skills = local.Skills?.DeepClone().AsArray() ?? [];
        foreach (var peer in peers)
        {
            foreach (var skill in peer.Skills)
            {
                routes.Add(Str(skill["id"])!, peer);
                if (((FederatedA2A)peer.Spec).Public) skills.Add(skill.DeepClone());
            }
        }
        static string Key(CallContext c, string id) => "federation:a2a:" + c.Gateway.Absolute("/a2a") + ":" + id;
        static string? Owner(CallContext c) => c.Principal.Anonymous ? null : c.Principal.Id;
        async ValueTask<JsonObject> Resolve(CallContext c, string id)
        {
            var row = await store.GetAsync(Key(c, id), c.Cancellation) as JsonObject;
            if (row == null || !routes.TryGetValue(Str(row["selector"]) ?? "", out var peer) ||
                Str(row["endpoint"]) is not { } endpoint || endpoint != peer.Url.AbsoluteUri && endpoint != peer.Spec.Url ||
                !row.ContainsKey("owner") || Str(row["owner"]) != Owner(c) || Str(row["tenant"]) != c.Principal.Tenant ||
                !c.Principal.Has(((FederatedA2A)peer.Spec).Scopes ?? []) || !c.Principal.Has(scopes))
                throw MissingBinding();
            return row;
        }

        async ValueTask<JsonObject> Delegate(CallContext c, string selector, JsonObject prior, string? tid, JsonObject? message, bool cancel = false)
        {
            var peer = routes[selector];
            bool modern = peer.Version == "1.0";
            var method = message != null ? (modern ? "SendMessage" : "message/send") :
                cancel ? (modern ? "CancelTask" : "tasks/cancel") : (modern ? "GetTask" : "tasks/get");
            JsonObject parameters = new();
            if (message != null)
            {
                parameters["message"] = modern ? ModernEvent(message) : message;
                if (c.AcceptedOutputModes != null) parameters["configuration"] = new JsonObject { ["acceptedOutputModes"] = c.AcceptedOutputModes.DeepClone() };
            }
            else parameters["id"] = Str(prior["taskId"]);
            try
            {
                var response = await peer.AgentRequestAsync(method, parameters, c.Cancellation);
                bool isMessage = message != null && Str(response["kind"]) == "message";
                var raw = response;
                if (modern && message != null)
                {
                    isMessage = response["message"] != null;
                    Check(isMessage != (response["task"] != null));
                    raw = response[isMessage ? "message" : "task"]!.AsObject();
                }
                var oldContext = Str(prior["contextId"]);
                var remote = Str(raw["contextId"]);
                Check(!raw.ContainsKey("contextId") || remote != null);
                Check(string.IsNullOrEmpty(oldContext) || string.IsNullOrEmpty(remote) || oldContext == remote);
                if (string.IsNullOrEmpty(remote)) remote = oldContext;
                var cid = Str(prior["localContext"]) ?? (remote != null ? ContextPrefix + Guid.NewGuid() : null);
                JsonObject binding = new() { ["selector"] = selector, ["endpoint"] = peer.Url.AbsoluteUri, ["owner"] = Owner(c) };
                if (c.Principal.Tenant != null) binding["tenant"] = c.Principal.Tenant;
                if (remote != null) { binding["contextId"] = remote; binding["localContext"] = cid; }
                var task = Str(prior["taskId"]);
                JsonObject result;
                if (isMessage)
                {
                    Check(raw["taskId"] == null || Str(raw["taskId"]) == task);
                    result = AgentReply(raw, modern, tid, cid);
                    Check(Str(result["role"]) == "agent");
                }
                else
                {
                    var next = Str(raw["id"]);
                    Check((modern || Str(raw["kind"]) == "task") && !string.IsNullOrEmpty(next) && (task == null || next == task));
                    tid ??= TaskPrefix + Guid.NewGuid();
                    task = next; result = TaskReply(raw, modern, tid, cid);
                    if (Owner(c) is { } owner)
                    {
                        var meta = new JsonObject { ["owner"] = owner };
                        if (c.Principal.Tenant != null) meta["tenant"] = c.Principal.Tenant;
                        result["metadata"] = meta;
                    }
                }
                if (cid != null) await store.SetAsync(Key(c, cid), binding.DeepClone(), TimeSpan.FromDays(1), c.Cancellation);
                if (tid != null && task != null)
                {
                    binding["taskId"] = task;
                    await store.SetAsync(Key(c, tid), binding, TimeSpan.FromDays(1), c.Cancellation);
                }
                return result;
            }
            catch
            {
                c.Cancellation.ThrowIfCancellationRequested();
                throw new AgentRequestException(-32603, "The remote agent could not complete this request.");
            }
        }

        GatewayHandler TaskRoute(bool cancel) => async (args, c) =>
        {
            var id = Str(args["id"]) ?? throw MissingBinding();
            if (!IsDelegatedTask(id))
            {
                var callback = cancel ? local.OnCancelTask : local.OnGetTask;
                return callback == null ? UseLocalTask : await callback(args, c);
            }
            var prior = await Resolve(c, id);
            if (Str(prior["taskId"]) == null) throw MissingBinding();
            return await Delegate(c, Str(prior["selector"])!, prior, id, null, cancel);
        };
        async ValueTask<JsonObject> Message(JsonObject message, CallContext c)
        {
            var tid = Str(message["taskId"]); var cid = Str(message["contextId"]);
            var task = IsDelegatedTask(tid);
            var context = cid?.StartsWith(ContextPrefix, StringComparison.Ordinal) == true;
            var meta = message["metadata"]?.DeepClone() as JsonObject ?? new();
            if (!meta.ContainsKey(Selector) && !task && !context)
            {
                if (local.OnMessage == null) throw new AgentRequestException(-32004, "Select a federated agent skill.");
                return await local.OnMessage(message, c);
            }
            JsonObject prior = task || context ? await Resolve(c, (task ? tid : cid)!) : new();
            var key = meta.Remove(Selector, out var value) ? Str(value) : Str(prior["selector"]);
            if (key == null || !routes.TryGetValue(key, out var peer) || prior.Count > 0 && Str(prior["selector"]) != key ||
                message.ContainsKey("taskId") && !task || message.ContainsKey("contextId") && (!context || cid != Str(prior["localContext"])) ||
                message.ContainsKey("messageId") && Str(message["messageId"]) == null || Str(message["role"]) != "user" ||
                message["parts"] is not JsonArray { Count: > 0 })
                throw new AgentRequestException(-32602, "Invalid federated agent selection or message.");
            if (!c.Principal.Has(((FederatedA2A)peer.Spec).Scopes ?? []))
                throw new AgentRequestException(-32600, "Insufficient scope for this skill.");
            meta.Remove("owner");
            JsonObject outbound = new()
            {
                ["kind"] = "message",
                ["role"] = "user",
                ["messageId"] = Str(message["messageId"]) ?? Guid.NewGuid().ToString(),
                ["parts"] = message["parts"]!.DeepClone()
            };
            if (meta.Count != 0) outbound["metadata"] = meta;
            foreach (var k in new[] { "taskId", "contextId" }) if (prior[k] != null) outbound[k] = Str(prior[k]);
            return await Delegate(c, key, prior, tid, outbound);
        }
        return local with { Skills = skills, Scopes = scopes, DelegatedTasks = true, OnGetTask = TaskRoute(false), OnCancelTask = TaskRoute(true), OnMessage = Message };
    }
    internal sealed partial class Peer
    {
        internal async Task<JsonObject> AgentRequestAsync(string method, JsonObject args, CancellationToken token) =>
            (await ExchangeAsync(method, args, new() { ["a2a-version"] = Version }, token)).Result!;
    }
}
