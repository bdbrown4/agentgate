using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Collections.Concurrent;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private sealed class DelayedStream : MemoryStream
    {
        private int writers;
        public bool Overlapped;
        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref writers) != 1) Overlapped = true;
            try
            {
                await Task.Yield();
                await base.WriteAsync(buffer, cancellationToken);
            }
            finally { Interlocked.Decrement(ref writers); }
        }
    }

    private sealed class BlockedFrame : MemoryStream
    {
        public readonly TaskCompletionSource Started = Signal();
        public readonly TaskCompletionSource Release = Signal();

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            Started.TrySetResult();
            await Release.Task.WaitAsync(cancellationToken);
            await base.WriteAsync(buffer, cancellationToken);
        }
    }

    private static async Task DrainProgressBeforeFinalFrame()
    {
        var gateway = new AgentGateway(new("Progress", Site));
        var stream = new BlockedFrame();
        var reported = Signal();
        Task[]? writes = null;
        gateway.Tool(new("report", "Test", Obj, (_, call) =>
        {
            writes = [call.ProgressAsync(1), call.ProgressAsync(2)];
            reported.TrySetResult();
            return ValueTask.FromResult(new JsonObject { ["done"] = true });
        }, Public: true));
        var request = Tool("report", true);
        request.Response.Body = stream;
        var handling = gateway.HandleAsync(request);
        try
        {
            await Task.WhenAll(reported.Task, stream.Started.Task).WaitAsync(TimeSpan.FromSeconds(5));
            Require(!handling.IsCompleted, "request finished with a pending progress frame");
        }
        finally { stream.Release.TrySetResult(); }

        await Task.WhenAll(handling, Task.WhenAll(writes!)).WaitAsync(TimeSpan.FromSeconds(5));
        var frames = Raw(request).Split("\n\n", StringSplitOptions.RemoveEmptyEntries);
        Require(frames.Length == 3 && frames[0].Contains("\"progress\":1")
            && frames[1].Contains("\"progress\":2") && frames[2].Contains("\"result\""),
            "the final response must follow both admitted progress frames in order");
    }

    private sealed class SharedNotice : IApprovalService
    {
        readonly JsonObject pending = new() { ["isError"] = true };
        public void Mount(AgentGateway gateway) { }
        public ValueTask<JsonObject?> AuthorizeAsync(CallContext context, JsonObject descriptor, JsonObject arguments,
            JsonObject parameters, bool modern) => ValueTask.FromResult<JsonObject?>(pending);
    }

    internal static async Task Mcp()
    {
        await DrainProgressBeforeFinalFrame();
        var events = new ConcurrentQueue<JsonObject>();
        var gateway = new AgentGateway(new("Checks", Site, OnEvent: events.Enqueue));
        CallContext? saved = null;
        int writes = 0;
        gateway.Tool(new("watch", "Watch", Obj, async (_, call) =>
        {
            saved = call;
            await Task.WhenAll(Enumerable.Range(1, 48).Select(i => call.ProgressAsync(i)));
            return new JsonObject { ["ok"] = true };
        }, Public: true));
        gateway.Tool(new("write", "Write", Obj, (_, _) =>
        {
            ++writes;
            return ValueTask.FromResult(new JsonObject { ["ok"] = true });
        }, Public: true));
        gateway.Tool(new("unserializable", "Test", Obj, (_, _) => ValueTask.FromResult(new JsonObject
        {
            ["structuredContent"] = new JsonObject { ["n"] = double.NaN }
        }), Public: true));
        gateway.Tool(new("menu", "Menu", Obj, (_, _) => ValueTask.FromResult(new JsonObject
        {
            ["city"] = "東京", ["dish"] = "Fish & Chips <hot>"
        }), Public: true));
        gateway.Tool(new("own_timeout", "Test", Obj, (_, _) => throw new TimeoutException("provider error"), Public: true));
        var unblock = Signal();
        var late = Signal();
        gateway.Tool(new("slow", "Test", Obj, (_, call) =>
        {
            unblock.Task.Wait(TimeSpan.FromSeconds(5));
            call.ProgressAsync(1).GetAwaiter().GetResult();
            late.TrySetResult();
            return ValueTask.FromResult(new JsonObject());
        }, Public: true, TimeoutMs: 25));
        var started = Signal();
        gateway.Tool(new("pending", "Test", Obj, async (_, call) =>
        {
            started.TrySetResult();
            await Task.Delay(Timeout.Infinite, call.Cancellation);
            return new();
        }, Public: true));
        gateway.Prompt("plan", (_, _) => throw new Exception("missing day reached prompt"),
            arguments: new JsonArray(new JsonObject { ["name"] = "day", ["required"] = true }));

        gateway.Prompt("optional", (_, _) => throw new Exception("invalid arguments reached the prompt"));
        var malformed = Context(body: """{"jsonrpc":"2.0","id":7,"method":"prompts/get","params":{"name":"optional","arguments":[]}}""");
        await gateway.HandleAsync(malformed);
        Require((int?)Json(malformed)["error"]?["code"] == -32602, "invalid optional prompt arguments");

        var menu = Tool("menu");
        await gateway.HandleAsync(menu);
        var text = (string)Json(menu)["result"]!["content"]![0]!["text"]!;
        Require(text.Contains("東京") && text.Contains("Fish & Chips <hot>"), "Unreadable tool text");
        var watch = Tool("watch", true);
        var stream = new DelayedStream();
        watch.Response.Body = stream;
        await gateway.HandleAsync(watch);
        var finished = Raw(watch);
        await saved!.ProgressAsync(49);
        Require(!stream.Overlapped && Raw(watch) == finished && !ReferenceEquals(saved.Http, watch), "unsafe progress callback");
        var frames = finished.Split("\n\n", StringSplitOptions.RemoveEmptyEntries)
            .Select(s => JsonNode.Parse(s.Split("data: ")[1])!).ToList();
        Require(frames.Count == 49 && frames.Last()["result"] != null, "progress frames lost");

        var own = Tool("own_timeout");
        await gateway.HandleAsync(own);
        Require(Raw(own).Contains("Tool failed") && !Raw(own).Contains("provider error"), "provider timeout misclassified");
        var deadline = Tool("slow", true);
        await gateway.HandleAsync(deadline).WaitAsync(TimeSpan.FromSeconds(2));
        var completed = Raw(deadline);
        unblock.TrySetResult();
        await late.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Require(Raw(deadline) == completed && completed.Contains("timed out after 25ms"), "tool clock / late progress");

        var pending = Tool("pending");
        using var cancel = new CancellationTokenSource();
        pending.RequestAborted = cancel.Token;
        var task = gateway.HandleAsync(pending);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await cancel.CancelAsync();
        await ExpectAbort(task);
        Require(events.Count(e => (string?)e["tool"] == "pending" && (bool?)e["cancelled"] == true) == 1, "missing cancellation audit");

        const string write = """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write"}}""";
        const string invalid = """{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"unserializable"}}""";
        foreach (var bad in new[] { """{"id":3,"id":4}""", """{"v":"\ud800"}""" })
        {
            var batch = Context(body: "[" + write + "," + bad + "]");
            await gateway.HandleAsync(batch);
            Require(batch.Response.StatusCode == 400 && writes == 0, "malformed batch reached write");
        }
        var mixed = Context(body: "[" + write + "," + invalid + "]");
        await gateway.HandleAsync(mixed);
        Require(writes == 1 && Json(mixed)[0]!["result"] != null && Json(mixed)[1]!["error"] != null, "batch lost earlier result");
        var prompt = Context(body: """{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"plan"}}""");
        await gateway.HandleAsync(prompt);
        Require((int?)Json(prompt)["error"]?["code"] == -32602 && Raw(prompt).Contains("day"), "required prompt argument");
        var approval = new AgentGateway(new("Approval", Site, Approvals: new SharedNotice()));
        approval.Tool(new("pending", "Test", Obj, (_, _) => throw new Exception("executed"), Public: true));
        for (int i = 0; i < 2; ++i)
        {
            var request = Tool("pending");
            await approval.HandleAsync(request);
            Require((bool?)Json(request)["result"]?["isError"] == true, "shared approval notice was mutated");
        }
        Console.WriteLine("PASS MCP progress, deadlines, cancellation, batch, prompts and reusable approval replies.");
    }
}
