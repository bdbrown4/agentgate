using AgentGate.Connect;
using System.Text.Json.Nodes;

sealed partial class Consumer
{
    private async Task<object> Cancellation(JsonObject c)
    {
        var requests = c["calls"]!.AsArray();
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var trace = new System.Collections.Concurrent.ConcurrentQueue<string>();
        var pending = requests.Count;
        var stage = (string)c["phase"]!;
        var guard = TimeSpan.FromSeconds(5);
        async Task Step(string phase)
        {
            trace.Enqueue(phase);
            if (phase != stage) return;
            if (Interlocked.Decrement(ref pending) == 0) entered.TrySetResult();
            await release.Task;
        }
        var gate = stage != "approval" ? null : new ApprovalGate(store, new(Path: "/review",
            CsrfSecret: "fixture-only", Require: ["fold"],
            Channels: [new("fixture", async (_, _) => { await Step("approval"); return null; })]));
        var metrics = new McpAnalytics();
        var g = new AgentGateway(new GatewayOptions("Deadline", Site, Approvals: gate,
            Keys: [new("alice"), new("bob")],
            BeforeToolCall: async (_, _) => { await Step("before"); return null; },
            AfterToolCall: async (_, _, _) => { await Step("after"); return null; }) { McpAnalytics = metrics });
        g.Tool(new GatewayTool("fold", "", new() { ["type"] = "object" }, async (_, _) =>
        {
            await Step("run");
            return new JsonObject { ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = "done" }) };
        }, Public: true, TimeoutMs: (int)c["timeout"]!, ParseInput: async (args, _) => { await Step("parse"); return args; }));
        var calls = requests.Select(item => Exchange(g, item!.AsObject())).ToArray();
        try
        {
            await entered.Task.WaitAsync(guard);
            var ack = c["cancel"] is JsonObject cancel
                ? (int)System.Text.Json.JsonSerializer.SerializeToNode(await Exchange(g, cancel))!["status"]! : 0;
            if ((int)c["delay"]! > 0) await Task.Delay((int)c["delay"]!);
            if ((bool)c["wait"]!) await calls[0].WaitAsync(guard);
            release.TrySetResult();
            var replies = await Task.WhenAll(calls).WaitAsync(guard);
            await Task.Yield();
            return new { ack, replies, trace = trace.ToArray(), counts = metrics.Snapshot() };
        }
        finally { release.TrySetResult(); }
    }
}
