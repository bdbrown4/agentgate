using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Text;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static DefaultHttpContext A2A(string method, string? taskId = null, string? who = "alice",
        string? version = null, JsonObject? message = null, int? history = null)
    {
        var parameters = new JsonObject();
        if (method.StartsWith("tasks/") || method is "GetTask" or "CancelTask") parameters["id"] = taskId;
        else
        {
            message ??= ParseObject("""{"role":"user","parts":[{"kind":"text","text":"Pickup?"}]}""");
            if (taskId != null) message["taskId"] = taskId;
            parameters["message"] = message;
            if (history != null) parameters["configuration"] = new JsonObject { ["historyLength"] = history };
        }
        var request = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = "call", ["method"] = method, ["params"] = parameters };
        var c = Context("/a2a", request.ToJsonString());
        if (who != null) c.Request.Headers.Authorization = "Bearer " + who;
        if (version != null) c.Request.Headers["A2A-Version"] = version;
        return c;
    }

    private static JsonObject TaskEvent(string id, string state = "working") => new()
    {
        ["id"] = id, ["kind"] = "task", ["status"] = new JsonObject { ["state"] = state },
        ["history"] = new JsonArray(new JsonObject { ["messageId"] = "start" }, new JsonObject { ["messageId"] = "end" })
    };

    private static async Task<JsonNode> CallAgent(AgentGateway gateway, DefaultHttpContext request)
    {
        await gateway.HandleAsync(request).WaitAsync(TimeSpan.FromSeconds(5));
        Require(request.Response.StatusCode == 200, "Unexpected A2A status");
        return Json(request);
    }

    public static async Task AgentChecks()
    {
        await AgentShapes();
        await AgentScopeRevocation();
        await AgentCancellation(false);
        await AgentCancellation(true);
        await AgentDisconnect();
        await AgentConcurrency();
        await AgentFederation();
        await AgentTerminalFederation();
        await AgentCustomOwnership();
        Console.WriteLine("PASS A2A task cancellation, disconnects, concurrent writes, versioned shapes and tenant checks.");
    }

    private static async Task AgentShapes()
    {
        var calls = 0;
        JsonObject? observed = null;
        var gate = new AgentGateway(new("Example", Site, Keys: [new("alice")], A2A: new(OnMessage: (input, _) =>
        {
            calls++;
            observed = input;
            return ValueTask.FromResult(input["role"]?.ToString() == "agent" ?
                new JsonObject { ["kind"] = "message", ["role"] = "agent", ["parts"] = input["parts"]!.DeepClone() }
                : TaskEvent("current"));
        })));
        var card = gate.AgentCard(true);
        Require((string?)card["securitySchemes"]?["apiKey"]?["apiKeySecurityScheme"]?["location"] == "header" &&
            (string?)card["securitySchemes"]?["bearer"]?["httpAuthSecurityScheme"]?["scheme"] == "bearer" &&
            card["securityRequirements"]?[0]?["schemes"]?["apiKey"]?["list"] is JsonArray { Count: 0 } &&
            (string?)gate.AgentCard()["securitySchemes"]?["apiKey"]?["type"] == "apiKey", "A2A security shape");
        foreach (var version in new[] { "2.0", "99", "1x" })
            Require((int?)(await CallAgent(gate, A2A("SendMessage", version: version)))["error"]?["code"] == -32009,
                "Unsupported major version");
        var absent = await CallAgent(gate, A2A("message/send", "absent"));
        Require((int?)absent["error"]?["code"] == -32001 && calls == 0, "Caller started an arbitrary task");
        var result = await CallAgent(gate, A2A("message/send", version: "0.3", history: 1));
        Require(result["result"]?["history"] is JsonArray { Count: 1 }, "History length on message/send");
        var follow = await CallAgent(gate, A2A("SendMessage", "current", version: "1.1", history: 0));
        Require(follow["result"]?["task"]?["history"] == null && calls == 2, "Modern history length");
        var full = await CallAgent(gate, A2A("tasks/get", "current"));
        Require(full["result"]?["history"] is JsonArray { Count: 2 }, "History trimming changed stored state");
        foreach (var operation in new[] { "tasks/get", "tasks/cancel", "message/send" })
            Require((int?)(await CallAgent(gate, A2A(operation, "current", null)))["error"]?["code"] == -32001,
                "Anonymous access to a signed-in task");
        await CallAgent(gate, A2A("tasks/cancel", "current"));
        Require((int?)(await CallAgent(gate, A2A("message/send", "current")))["error"]?["code"] == -32004 &&
            calls == 2, "Caller restarted a canceled task");
        foreach (var field in new[] { "url", "raw" })
        {
            var part = new JsonObject { [field] = field == "url" ? "https://file.example" : "YQ==",
                ["filename"] = "note.txt", ["mediaType"] = "text/plain", ["metadata"] = new JsonObject { ["size"] = 1 } };
            var inbound = new JsonObject { ["role"] = "ROLE_AGENT", ["parts"] = new JsonArray(part) };
            var file = await CallAgent(gate, A2A("SendMessage", version: "1.0", message: inbound));
            Require((string?)observed?["parts"]?[0]?["file"]?["mimeType"] == "text/plain" &&
                (string?)observed?["parts"]?[0]?["file"]?["name"] == "note.txt" &&
                observed?["parts"]?[0]?["mediaType"] == null &&
                JsonNode.DeepEquals(part, file["result"]?["message"]?["parts"]?[0]), "File conversion lost metadata");
        }
    }

    private static async Task AgentScopeRevocation()
    {
        var tasks = new MemoryTaskStore();
        AgentGateway Worker(string[] grants, string state) => new(new("Example", Site,
            Keys: [new("alice", Scopes: grants)],
            A2A: new(Scopes: ["talk"], Store: tasks,
                OnMessage: (_, _) => ValueTask.FromResult(TaskEvent(state, state)))));
        foreach (var state in new[] { "working", "completed" })
        {
            var allowed = Worker(["talk"], state);
            var revoked = Worker(["unrelated"], state);
            await CallAgent(allowed, A2A("message/send"));
            foreach (var method in new[] { "tasks/get", "tasks/cancel", "GetTask", "CancelTask" })
            {
                var reply = await CallAgent(revoked, A2A(method, state, version: method.Contains('/') ? "0.3" : "1.0"));
                Require((int?)reply["error"]?["code"] == -32001, "Task requires current A2A scopes for " + method);
            }
            var original = await CallAgent(allowed, A2A("tasks/get", state));
            Require((string?)original["result"]?["status"]?["state"] == state, "Denied cancellation changed task");
        }
    }

    private static async Task AgentCancellation(bool replica)
    {
        using var store = new ProbeStore();
        var starting = Signal();
        var continuing = Signal();
        var observed = 0;
        async Task Wait(CallContext call)
        {
            try { await Task.Delay(TimeSpan.FromSeconds(5), call.Cancellation); }
            catch (OperationCanceledException) { Interlocked.Increment(ref observed); }
        }
        async IAsyncEnumerable<JsonObject> Stream(JsonObject _, CallContext call)
        {
            yield return TaskEvent("delivery");
            starting.TrySetResult();
            await Wait(call);
            yield return TaskEvent("delivery", "completed");
        }
        AgentGateway Worker() => new(new("Example", Site, Keys: [new("alice")], A2A: new(Store: new StateTaskStore(store),
            Stream: Stream, OnMessage: async (_, call) =>
            {
                continuing.TrySetResult();
                await Wait(call);
                return TaskEvent("delivery", "completed");
            })));
        var worker = Worker();
        var initial = A2A("message/stream");
        var send = worker.HandleAsync(initial);
        await starting.Task.WaitAsync(TimeSpan.FromSeconds(3));
        var continuation = CallAgent(worker, A2A("message/send", "delivery"));
        await continuing.Task.WaitAsync(TimeSpan.FromSeconds(3));
        var canceled = await CallAgent(replica ? Worker() : worker, A2A("tasks/cancel", "delivery"));
        await send.WaitAsync(TimeSpan.FromSeconds(3));
        var final = await continuation;
        Require((string?)canceled["result"]?["status"]?["state"] == "canceled" && observed == 2 &&
            (string?)final["result"]?["status"]?["state"] == "canceled" && Raw(initial).Contains("canceled")
            && !Raw(initial).Contains("completed"), "Cancellation lost or failed to reach an active handler");
        var read = await CallAgent(Worker(), A2A("tasks/get", "delivery"));
        Require((string?)read["result"]?["status"]?["state"] == "canceled", "A later result overwrote cancellation");
    }

    private static async Task AgentDisconnect()
    {
        foreach (var streaming in new[] { true, false })
        {
            using var closed = new CancellationTokenSource();
            var store = new MemoryTaskStore();
            JsonObject Finish(CallContext call)
            {
                closed.Cancel();
                call.Cancellation.ThrowIfCancellationRequested();
                call.Http.RequestAborted.ThrowIfCancellationRequested();
                return TaskEvent("outcome", "completed");
            }
            async IAsyncEnumerable<JsonObject> Stream(JsonObject _, CallContext call)
            {
                yield return TaskEvent("outcome");
                await Task.Yield();
                yield return Finish(call);
            }
            var gateway = new AgentGateway(new("Example", Site, Keys: [new("alice")], A2A: new(Store: store, Stream: Stream,
                OnMessage: (_, call) => ValueTask.FromResult(Finish(call)))));
            var request = A2A(streaming ? "message/stream" : "message/send");
            request.RequestAborted = closed.Token;
            await ExpectAbort(gateway.HandleAsync(request));
            Require((string?)(await store.GetAsync("outcome", default))?["status"]?["state"] == "completed",
                "Client disconnect discarded the final task state");
        }
    }

    private sealed class DelayedTaskStore : IAgentTaskStore
    {
        private readonly MemoryTaskStore inner = new();
        internal readonly TaskCompletionSource started = Signal(), release = Signal();
        public ValueTask<JsonObject?> GetAsync(string id, CancellationToken token) => inner.GetAsync(id, token);
        public async ValueTask SetAsync(JsonObject task, CancellationToken token)
        {
            if ((string?)task["id"] == "slow")
            {
                started.TrySetResult();
                await release.Task.WaitAsync(TimeSpan.FromSeconds(4), token);
            }
            await inner.SetAsync(task, token);
        }
    }

    private sealed class RacingTaskStore(IStateStore store) : IAtomicAgentTaskStore
    {
        private readonly StateTaskStore inner = new(store);
        private readonly TaskCompletionSource both = Signal();
        private int calls;
        internal int Conflicts;
        public ValueTask<JsonObject?> GetAsync(string id, CancellationToken token) => inner.GetAsync(id, token);
        public ValueTask SetAsync(JsonObject task, CancellationToken token) => inner.SetAsync(task, token);
        public async ValueTask<bool> CompareAndSetAsync(string id, JsonObject? expected, JsonObject task, CancellationToken token)
        {
            if (expected != null && Interlocked.Increment(ref calls) <= 2)
            {
                if (calls == 2) both.TrySetResult();
                await both.Task.WaitAsync(TimeSpan.FromSeconds(3), token);
            }
            var saved = await inner.CompareAndSetAsync(id, expected, task, token);
            if (!saved) Interlocked.Increment(ref Conflicts);
            return saved;
        }
    }

    private static async Task AgentConcurrency()
    {
        var delayed = new DelayedTaskStore();
        var gate = new AgentGateway(new("Example", Site, Keys: [new("alice")], A2A: new(Store: delayed,
            OnMessage: (msg, _) => ValueTask.FromResult(TaskEvent((string)msg["messageId"]!)))));
        DefaultHttpContext Begin(string id) => A2A("message/send", message: new JsonObject
            { ["messageId"] = id, ["parts"] = new JsonArray() });
        var slow = CallAgent(gate, Begin("slow"));
        await delayed.started.Task.WaitAsync(TimeSpan.FromSeconds(3));
        var early = await CallAgent(gate, Begin("parallel")).WaitAsync(TimeSpan.FromSeconds(2));
        Require((string?)early["result"]?["id"] == "parallel", "An unrelated task was blocked on the same lock");
        delayed.release.SetResult();
        await slow;

        using var state = new ProbeStore();
        var racing = new RacingTaskStore(state);
        AgentGateway Worker() => new(new("Example", Site, Keys: [new("alice")], A2A: new(Store: racing,
            OnMessage: (msg, _) => ValueTask.FromResult(msg["event"]!.DeepClone().AsObject()))));
        var first = Worker();
        var second = Worker();
        DefaultHttpContext Emit(JsonObject obj) => A2A("message/send", message: new JsonObject
            { ["parts"] = new JsonArray(), ["event"] = obj });
        DefaultHttpContext Chunk(string id, string text, bool append = false) => Emit(new JsonObject
        {
            ["taskId"] = "shared", ["kind"] = "artifact-update", ["append"] = append,
            ["artifact"] = new JsonObject { ["artifactId"] = id, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) }
        });
        await CallAgent(first, Emit(TaskEvent("shared")));
        await Task.WhenAll(CallAgent(first, Chunk("first", "A")), CallAgent(second, Chunk("second", "B")));
        Require(racing.Conflicts == 1 && (await racing.GetAsync("shared", default))?["artifacts"] is JsonArray { Count: 2 },
            "Concurrent updates lost one of the artifacts");
        await CallAgent(first, Chunk("first", "Hel"));
        await CallAgent(second, Chunk("first", "lo", true));
        await CallAgent(first, Chunk("first", " world", true));
        var artifacts = (await racing.GetAsync("shared", default))!["artifacts"]!.AsArray();
        var hello = artifacts.Single(x => (string?)x?["artifactId"] == "first")!;
        Require(artifacts.Count == 2 && string.Concat(hello["parts"]!.AsArray().Select(x => (string?)x!["text"])) == "Hello world",
            "Replace/append emitted duplicate artifacts");
    }

    private static async Task AgentTerminalFederation()
    {
        using var state = new ProbeStore();
        var calls = new List<string>();
        async Task<HttpResponseMessage> Respond(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.Method == HttpMethod.Get)
                return new() { Content = new StringContent("""{"skills":[{"id":"test","name":"Test","description":"Local"}]}""",
                    Encoding.UTF8, "application/json") };
            var req = ParseObject(await request.Content!.ReadAsStringAsync(ct));
            var method = (string)req["method"]!;
            calls.Add(method);
            var remote = TaskEvent("remote", method == "message/send" ? "completed" : "working");
            remote.Remove("history");
            var result = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = req["id"]!.DeepClone(), ["result"] = remote };
            return new() { Content = new StringContent(result.ToJsonString(), Encoding.UTF8, "application/json") };
        }
        var peer = new FederatedA2A("help", "https://agent.example", ["test"], Scopes: ["use"]) { Send = Respond };
        var config = new GatewayOptions("Site", Site,
            Verify: (key, _) => ValueTask.FromResult<Principal?>(new(key == "foreign" ? "another" : "caller",
                "same name", key == "missing" ? [] : ["use"], Tenant: key == "other" ? "beta" : "alpha")),
            A2A: new(Store: new StateTaskStore(state)));
        Task<AgentGateway> Worker(FederatedA2A source, bool enabled = true) => Federation.CreateGatewayAsync(config,
            new(A2A: [source], Store: state, Controls: new(Enabled: enabled)));
        var first = await Worker(peer);
        var sent = await CallAgent(first, A2A("message/send", message: ParseObject("""
            {"role":"user","parts":[{"kind":"text","text":"Hello"}],"metadata":{"agentgate.skill":"help__test"}}
            """)));
        Require((string?)sent["result"]?["status"]?["state"] == "completed", "Missing completed task: " + sent);
        var id = (string)sent["result"]!["id"]!;
        var changedEndpoint = await Worker(peer with { Url = "https://agent.example/v2" });
        var changedScope = await Worker(peer with { Scopes = ["restricted"] });
        var disabled = await Worker(peer, false);
        var replica = await Worker(peer);
        var local = new AgentGateway(config);
        foreach (var (gateway, key) in new[]
        {
            (changedEndpoint, "alice"), (changedScope, "alice"), (disabled, "alice"), (local, "alice"),
            (replica, "foreign"), (replica, "missing"), (replica, "other")
        })
            foreach (var method in new[] { "tasks/get", "tasks/cancel", "message/send" })
            {
                var answer = await CallAgent(gateway, A2A(method, id, key));
                Require((int?)answer["error"]?["code"] == -32001, "Delegated access survived reconfiguration: " + answer);
            }
        Require(calls.SequenceEqual(["message/send"]), "Denied operations reached the peer");
        var get = await CallAgent(replica, A2A("tasks/get", id));
        Require((string?)get["result"]?["status"]?["state"] == "completed", "A read reopened a completed task");
        Require((int?)(await CallAgent(replica, A2A("tasks/cancel", id)))["error"]?["code"] == -32002 &&
            (int?)(await CallAgent(replica, A2A("message/send", id)))["error"]?["code"] == -32004 &&
            calls.SequenceEqual(["message/send", "tasks/get", "tasks/get", "tasks/get"]),
            "Terminal lookup must check current read access without canceling or restarting work");

        var bindingKey = "federation:a2a:" + Site + "/a2a:" + id;
        await state.DeleteAsync(bindingKey);
        var expired = await CallAgent(replica, A2A("GetTask", id, version: "1.0"));
        Require((int?)expired["error"]?["code"] == -32001 && calls.Count == 4,
            "An expired binding exposed the cached terminal task");
    }

    private static async Task AgentCustomOwnership()
    {
        var task = TaskEvent("custom");
        var gate = new AgentGateway(new("Example", Site, Keys: [new("alice")], A2A: new(
            OnMessage: (_, _) => ValueTask.FromResult(TaskEvent("custom")),
            OnGetTask: (_, _) => ValueTask.FromResult(task),
            OnCancelTask: (_, _) => ValueTask.FromResult(task))));
        await CallAgent(gate, A2A("message/send"));
        task["metadata"] = new JsonObject { ["tenant"] = "other" };
        foreach (var method in new[] { "tasks/get", "tasks/cancel", "message/send" })
            Require((int?)(await CallAgent(gate, A2A(method, "custom")))["error"]?["code"] == -32001,
                "A handler's mismatched tenant fell through to the local task");
        task = TaskEvent("custom", "canceled");
        task["metadata"] = new JsonObject { ["detail"] = "no owner" };
        await CallAgent(gate, A2A("tasks/cancel", "custom"));
        Require((int?)(await CallAgent(gate, A2A("tasks/get", "custom", null)))["error"]?["code"] == -32001,
            "A cancellation discarded task ownership");
        var later = await CallAgent(gate, A2A("tasks/get", "custom"));
        Require((string?)later["result"]?["status"]?["state"] == "canceled", "Lost the original task owner");
    }

    private static async Task AgentFederation()
    {
        using var store = new ProbeStore();
        var calls = new List<string>();
        async Task<HttpResponseMessage> Respond(HttpRequestMessage r, CancellationToken ct)
        {
            if (r.Method == HttpMethod.Get) return new()
            {
                Content = new StringContent("""{"skills":[{"id":"test","name":"One","description":"Local"}]}""",
                    Encoding.UTF8, "application/json")
            };
            var doc = ParseObject(await r.Content!.ReadAsStringAsync(ct));
            calls.Add((string)doc["method"]!);
            var task = TaskEvent("upstream");
            task.Remove("history");
            var envelope = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = doc["id"]!.DeepClone(), ["result"] = task };
            return new() { Content = new StringContent(envelope.ToJsonString(), Encoding.UTF8, "application/json") };
        }
        var peer = new FederatedA2A("help", "https://agent.example", ["test"], Scopes: ["use"]) { Send = Respond };
        Task<AgentGateway> Build() => Federation.CreateGatewayAsync(new("Site", Site, Verify: (tenant, _) =>
            ValueTask.FromResult<Principal?>(new("shared", "one", ["use"], Tenant: tenant))),
            new(A2A: [peer], Store: store));
        var first = await Build();
        var second = await Build();
        var sent = await CallAgent(first, A2A("message/send", message: ParseObject("""
            {"role":"user","parts":[{"kind":"text","text":"Hello"}],"metadata":{"agentgate.skill":"help__test"}}
            """)));
        Require(sent["result"]?["id"] != null, "Missing delegated task: " + sent);
        var id = (string)sent["result"]!["id"]!;
        var key = "federation:a2a:" + Site + "/a2a:" + id;
        var binding = (await store.GetAsync(key))!.AsObject();
        Require((string?)binding["endpoint"] == "https://agent.example/", "Unnormalized delegated endpoint");
        binding["endpoint"] = "https://agent.example";
        await store.SetAsync(key, binding);
        foreach (var operation in new[] { "tasks/get", "tasks/cancel", "message/send" })
            Require((int?)(await CallAgent(second, A2A(operation, id, "tenant-two")))["error"]?["code"] == -32001,
                "Another tenant accessed the delegated task");
        Require(calls.Count == 1, "Foreign tenant reached the upstream service");
        var resumed = await CallAgent(second, A2A("message/send", id));
        Require((string?)resumed["result"]?["id"] == id &&
            calls.SequenceEqual(["message/send", "tasks/get", "message/send"]),
            "Delegated owner could not resume on the other worker");
    }
}
