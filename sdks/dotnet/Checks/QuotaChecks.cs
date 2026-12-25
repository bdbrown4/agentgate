using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using System.Net;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static async Task RateChecks()
    {
        await ConnectQuotaChecks();
        const string rpc = """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ping","arguments":{}}}""";
        using var backend = new ProbeStore();
        foreach (bool shared in new[] { false, true })
        {
            var gateway = new AgentGateway(new("Quota", Site,
                RateLimit: new RateLimiter(max: 3, windowMs: 600000, store: shared ? backend : null)));
            int effects = 0;
            gateway.Tool(new("ping", "Ping", Obj, (_, _) =>
                ValueTask.FromResult(new JsonObject { ["done"] = ++effects }), Public: true));
            var allowed = Context(body: "[" + rpc + "," + rpc + "]");
            var rejected = Context(body: "\ufeff[" + rpc + "," + rpc + "]");
            allowed.Connection.RemoteIpAddress = IPAddress.Loopback.MapToIPv6();
            rejected.Connection.RemoteIpAddress = IPAddress.Loopback;
            await gateway.HandleAsync(allowed);
            await gateway.HandleAsync(rejected);
            Require(allowed.Response.StatusCode == 200 && effects == 2 &&
                rejected.Response.StatusCode == 429, "Quota failed to reserve an entire batch");
        }

        var stalled = Signal();
        var resume = Signal();
        backend.Before = (op, _, _) =>
        {
            if (op != "increment") return;
            stalled.TrySetResult();
            resume.Task.Wait(TimeSpan.FromSeconds(5));
        };
        try
        {
            var gateway = new AgentGateway(new("Fallback", Site, RateLimit: new RateLimiter(store: backend)));
            var c = Context("/health");
            await gateway.HandleAsync(c);
            Require(c.Response.StatusCode == 200 && !stalled.Task.IsCompleted, "Health spent quota");
            var metadata = Context("/llms.txt");
            var pending = gateway.HandleAsync(metadata);
            await stalled.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await pending.WaitAsync(TimeSpan.FromSeconds(3));
            Require(metadata.Response.StatusCode == 200, "A failed backend prevented local admission");
        }
        finally { resume.TrySetResult(); }
    }

    private static async Task ConnectQuotaChecks()
    {
        var directory = Directory.CreateTempSubdirectory("agentgate-connect-");
        var plan = Path.Combine(directory.FullName, "plan.json");
        var api = Path.Combine(directory.FullName, "local.json");
        try
        {
            File.WriteAllText(plan, """
                {"version":1, "site":{"url":"https://gateway.test","name":"Local"},
                 "rateLimit":{"max":1,"windowMs":600000,"trustProxy":true},
                 "openapi":[{"namespace":"local","document":"local.json","url":"http://127.0.0.1:8443",
                    "allowLoopback":true,"operations":{"ping":{"public":true}}}]}
                """);
            File.WriteAllText(api, """
                {"openapi":"3.1.0","paths":{"/ping":{"get":{"operationId":"ping"}}}}
                """);
            var gateway = await new ConnectPlan(plan).CreateGatewayAsync(listener: new(IPAddress.Loopback, 8001));
            async Task<int> Check(string address)
            {
                var c = Context(body: """{"jsonrpc":"2.0","id":1,"method":"tools/list"}""");
                c.Request.Host = new("localhost", 8001);
                c.Request.Headers.Origin = "http://localhost:8001";
                c.Request.Headers["X-Forwarded-For"] = address;
                c.Connection.RemoteIpAddress = IPAddress.Loopback;
                await gateway.HandleAsync(c);
                return c.Response.StatusCode;
            }
            Require(await Check("192.0.2.35:8000") == 200 && await Check("192.0.2.35:8001") == 429 &&
                await Check("192.0.2.36:8001") == 200, "Connect proxy policy or localhost alias ignored");
        }
        finally
        {
            File.Delete(plan);
            File.Delete(api);
            directory.Delete();
        }
    }

    private sealed class Lifetime : IHostApplicationLifetime, IDisposable
    {
        private readonly CancellationTokenSource stop = new();
        public CancellationToken ApplicationStopping => stop.Token;
        public CancellationToken ApplicationStopped => default;
        public CancellationToken ApplicationStarted => default;
        public void StopApplication() => stop.Cancel();
        public void Dispose() => stop.Dispose();
    }

    private static async Task SessionChecks()
    {
        using var lifetime = new Lifetime();
        using var services = new ServiceCollection().AddSingleton<IHostApplicationLifetime>(lifetime).BuildServiceProvider();
        var gateway = new AgentGateway(new("Sessions", Site, Keys: [new("one"), new("two")],
            MaxSessions: 3, MaxSessionsPerPrincipal: 2));
        async Task<string> Create(string? key = null)
        {
            var c = Context(body: """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}""");
            if (key != null) c.Request.Headers["X-API-Key"] = key;
            await gateway.HandleAsync(c);
            return c.Response.Headers["Mcp-Session-Id"].ToString();
        }
        var stable = await Create("one");
        var active = await Create();
        Require(stable.Length > 0 && active.Length > 0, "Could not open sessions");
        var notifications = Context();
        notifications.RequestServices = services;
        notifications.Request.Headers.Accept = "text/event-stream";
        notifications.Request.Headers["Mcp-Session-Id"] = active;
        var channel = gateway.HandleAsync(notifications);
        Require(!channel.IsCompleted, "Expected notification channel");
        var idle = await Create();
        var newest = await Create();
        Require(newest.Length > 0 && gateway.SessionIds().Length == 3 && !gateway.SessionIds().Contains(idle) &&
            gateway.SessionIds().Contains(stable) && gateway.SessionIds().Contains(active),
            "Evicted active or another principal's session");
        Require(await Create("two") == "", "Full session table discarded another owner");
        lifetime.StopApplication();
        await channel.WaitAsync(TimeSpan.FromSeconds(2));
        Require(gateway.SessionIds().Length == 0, "Host stopping left sessions alive");
    }
}
