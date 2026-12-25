using AgentGate.Connect;
using AgentGate.Connect.Payments;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private sealed class Verifier(bool retry = false) : IMppMethod
    {
        public int Calls;
        public bool Idempotent => retry;
        public Func<int, Task>? OnCall { get; set; }
        public JsonObject Capabilities() => new() { ["name"] = "local" };
        public async ValueTask<string> VerifyAsync(JsonObject challenge, JsonObject payload, CancellationToken token)
        {
            Require(!token.CanBeCanceled, "Verifier was bound to transport cancellation");
            var count = Interlocked.Increment(ref Calls);
            if (OnCall != null) await OnCall(count);
            return "ref";
        }
    }

    private static readonly Money Price = new(175, new("USD", 2));

    private static string Proof(string challenge, string payload = "proof") =>
        Mpp.EncodeCredential(new JsonObject { ["challenge"] = challenge, ["payload"] = new JsonObject { ["type"] = payload } });

    private static JsonObject Meta(string credential) => new() { ["org.paymentauth/credential"] = credential };

    private static async Task Until(Func<ValueTask<bool>> ready)
    {
        using var wait = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (!await ready()) await Task.Delay(10, wait.Token);
    }

    private static async Task ExpectMpp(Task<JsonObject> task, string code, bool accepted = false)
    {
        try { await task; }
        catch (MppException e) when (e.Code == code && (e.Receipt != null) == accepted) { return; }
        throw new Exception($"Expected MPP {code} (accepted={accepted})");
    }

    public static async Task MppChecks()
    {
        await PaidHttp();
        await PaidMcp();
        await PaidLimits();
        await PaidDurability();
        Console.WriteLine("PASS MPP cancellation, timeouts, Unicode headers, binary replay, auth and claim recovery.");
    }

    private static async Task PaidHttp()
    {
        using var store = new ProbeStore();
        var entered = Signal();
        var resume = Signal();
        var verifier = new Verifier { OnCall = _ => { entered.TrySetResult(); return resume.Task; } };
        var mpp = new Mpp(store, "shop", "test", [verifier], "local");
        var gateway = new AgentGateway(new("Test", Site));
        int delivered = 0;
        byte[] input = [0x89, 0, 1, 1, 3, 245];
        byte[] output = [0xFF, 1, 2, 3];
        new MppResource(mpp, "/copy", Price, async (req, info, token) =>
        {
            Interlocked.Increment(ref delivered);
            var copy = new MemoryStream();
            await req.Body.CopyToAsync(copy, token);
            Require(!token.CanBeCanceled && copy.ToArray().SequenceEqual(input), "Request snapshot changed");
            var response = new HttpResponseMessage { Content = new ByteArrayContent(output) };
            response.Headers.TryAddWithoutValidation("X-File", "résumé");
            return response;
        }) { Method = "POST", Description = "Résumé ١" }.Mount(gateway);
        DefaultHttpContext Post(string? credential = null, byte[]? bytes = null)
        {
            var http = Context("/copy", method: "POST");
            http.Request.QueryString = new("?q=O'Neil&same=%27");
            http.Request.Body = new MemoryStream(bytes ?? input);
            if (credential != null) http.Request.Headers.Authorization = "Payment " + credential;
            return http;
        }

        var first = Post();
        await gateway.HandleAsync(first);
        var raw = first.Response.Headers.WWWAuthenticate.ToString();
        Require(raw.Length > 0 && raw.All(c => c < 127) && (string?)Json(first)["description"] == "Résumé ١", "Unsafe description");
        var challenge = Mpp.ParseChallenge(raw);
        var request = JsonNode.Parse(WebEncoders.Base64UrlDecode((string)challenge["request"]!))!;
        Require((string?)request["bodyHash"] == WebEncoders.Base64UrlEncode(SHA256.HashData(input))
            && (string?)request["query"] == "?q=O%27Neil&same=%27", "Incorrect binary request binding");
        var proof = Proof(raw);
        var different = Post(proof, [32]);
        await gateway.HandleAsync(different);
        Require((string?)Json(different)["error"] == "request_mismatch" && verifier.Calls == 0, "Different file passed");
        using var cancel = new CancellationTokenSource();
        var paid = Post(proof);
        paid.RequestAborted = cancel.Token;
        var work = gateway.HandleAsync(paid);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cancel.Cancel();
        await ExpectAbort(work);
        paid.Request.Body.Dispose();
        paid.Request.Headers.Clear();
        resume.SetResult();
        await Until(async () => (string?)(await mpp.OutcomeAsync((string)challenge["id"]!))?["status"] == "delivered");
        var replay = Post(proof);
        await gateway.HandleAsync(replay);
        Require(((MemoryStream)replay.Response.Body).ToArray().SequenceEqual(output) &&
            replay.Response.Headers.ContainsKey("Payment-Receipt") && !replay.Response.Headers.ContainsKey("X-File")
            && verifier.Calls == 1 && delivered == 1, "Payment or delivery repeated, or binary result changed");
    }

    private static async Task PaidMcp()
    {
        using var store = new ProbeStore();
        var entered = Signal();
        var resume = Signal();
        var verifier = new Verifier();
        var mpp = new Mpp(store, "shop", "test", [verifier], "local");
        var gateway = new AgentGateway(new("Test", Site));
        int deliveries = 0;
        new MppResource(mpp, "/text", Price, (_, _, _) => throw new Exception("Unexpected HTTP"))
        {
            OnDeliveryFailure = (_, _) => "refund-review",
            McpTool = new("pay", Obj, async (args, info, ct) =>
            {
                Interlocked.Increment(ref deliveries);
                if (args["fail"] != null) throw new IOException();
                entered.TrySetResult();
                await resume.Task.WaitAsync(ct);
                return new() { ["structuredContent"] = new JsonObject { ["value"] = "copy" } };
            }, TimeoutMs: 300)
        }.Mount(gateway);
        var args = new JsonObject { ["data"] = new string('x', 60000) };
        async Task<JsonNode> Send(string? proof = null)
        {
            var c = Tool("pay", arguments: args, meta: proof == null ? null : Meta(proof));
            await gateway.HandleAsync(c);
            return Json(c);
        }
        var challenge = (string)(await Send())["error"]!["data"]!["challenge"]!;
        Require(challenge.Length < 1000 && challenge.Contains("1.75 USD"), "Unbounded challenge or wrong unit");
        var proof = Proof(challenge);
        var slow = Send(proof);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var timedOut = await slow.WaitAsync(TimeSpan.FromSeconds(3));
        Require(timedOut["error"] != null || timedOut["result"]?["isError"] != null, "Tool deadline was ignored");
        var pending = (await Send(proof))["error"]!["data"]!;
        Require(pending["receipt"] != null && pending["challenge"] == null, "Missing pending receipt");
        resume.SetResult();
        var id = (string)Mpp.ParseChallenge(challenge)["id"]!;
        await Until(async () => (string?)(await mpp.OutcomeAsync(id))?["status"] == "delivered");
        var result = (await Send(proof))["result"]!;
        Require((string?)result["structuredContent"]?["value"] == "copy"
            && result["_meta"]?["org.paymentauth/receipt"] != null
            && verifier.Calls == 1 && deliveries == 1, "Paid MCP retry did not recover");
        args = new() { ["fail"] = true };
        proof = Proof((string)(await Send())["error"]!["data"]!["challenge"]!);
        _ = await Send(proof);
        var parked = (await Send(proof))["error"]!["data"]!;
        Require(parked["receipt"] != null && parked["challenge"] == null && verifier.Calls == 2,
            "Fresh challenge during refund review");
    }

    private static async Task PaidLimits()
    {
        using var store = new ProbeStore();
        var verifier = new Verifier();
        try
        {
            _ = new Mpp(store, "a|b", "test", [verifier], "local");
            throw new Exception("Bad realm accepted");
        }
        catch (ArgumentException e) when (e.Message.Contains('|')) { }
        var mpp = new Mpp(store, "shop", "test", [verifier], "local");
        var gateway = new AgentGateway(new("Test", Site,
            Verify: (value, _) => ValueTask.FromResult<Principal?>(value == "session" ? new("alice", "A", []) : null),
            Origins: ["https://buyer.test"]));
        new MppResource(mpp, "/cost", Price, (_, _, _) => throw new Exception("Unexpected HTTP"))
        {
            McpTool = new("pay", Obj, (_, _, _) => throw new Exception("Unexpected delivery"))
        }.Mount(gateway);
        var preflight = Context("/cost", method: "OPTIONS");
        preflight.Request.Headers.Origin = "https://buyer.test";
        await gateway.HandleAsync(preflight);
        Require(preflight.Response.Headers.AccessControlAllowHeaders.ToString().Contains("payment-authorization")
            && preflight.Response.Headers.AccessControlExposeHeaders.ToString().Contains("payment-receipt"),
            "Signed-in cross-origin payments not exposed");
        var anon = Context("/cost");
        await gateway.HandleAsync(anon);
        var tool = Tool("pay");
        await gateway.HandleAsync(tool);
        Require(anon.Response.StatusCode == 401 && (int?)Json(tool)["error"]?["code"] == -32001 && verifier.Calls == 0,
            "Paid endpoint did not require identity");
        var signed = Context("/cost");
        signed.Request.Headers.Authorization = "Bearer session";
        await gateway.HandleAsync(signed);
        var raw = signed.Response.Headers.WWWAuthenticate.ToString();
        Require(signed.Response.StatusCode == 402 && (string?)Mpp.ParseChallenge(raw)["header"] == "Payment-Authorization",
            "Missing alternative payment header");

        var env = Environment.GetEnvironmentVariable("AGENTGATE_ALLOW_SANDBOX");
        try
        {
            Environment.SetEnvironmentVariable("AGENTGATE_ALLOW_SANDBOX", null);
            var live = new AgentGateway(new("shop", "https://shop.test"));
            var resource = new MppResource(new Mpp(store, "shop", "test", [new SandboxMppMethod()], "sandbox"),
                "/test", Price, (_, _, _) => throw new Exception());
            try { resource.Mount(live); throw new Exception("Sandbox mounted without opt-in"); }
            catch (InvalidOperationException e) when (e.Message.Contains("sandbox", StringComparison.OrdinalIgnoreCase)) { }
        }
        finally { Environment.SetEnvironmentVariable("AGENTGATE_ALLOW_SANDBOX", env); }
    }

    private static async Task PaidDurability()
    {
        var clock = new ManualClock();
        using var store = new ProbeStore(clock);
        var verifier = new Verifier(retry: true)
        {
            OnCall = attempt => attempt == 1 ? throw new TaskCanceledException() : Task.CompletedTask
        };
        var mpp = new Mpp(store, "shop", "test", [verifier], "local",
            ttl: TimeSpan.FromSeconds(15), lease: TimeSpan.FromSeconds(5)) { Clock = clock };
        var args = new JsonObject { ["report"] = 3 };
        var raw = Mpp.SerializeChallenge(mpp.Issue(args));
        var id = (string)Mpp.ParseChallenge(raw)["id"]!;
        var proof = Proof(raw);
        await ExpectMpp(mpp.VerifyAsync(proof, args).AsTask(), "in_progress");
        await ExpectMpp(mpp.VerifyAsync(Proof(raw, "other"), args).AsTask(), "verification_failed");
        var accepted = await mpp.VerifyAsync(proof, args);
        Require(verifier.Calls == 2, "Only an idempotent verification may repeat");
        for (int step = 0; step < 100; step++)
        {
            clock.Advance(TimeSpan.FromSeconds(4));
            Require(await mpp.RenewAsync(accepted), "Live delivery expired");
        }
        foreach (var part in new[] { "outcome", "used", "payload", "accepted" })
            Require(await store.GetAsync("mpp:" + part + ":" + id) != null, "Lost " + part);
        clock.Advance(TimeSpan.FromSeconds(6));
        store.Before = (op, key, _) =>
        {
            if (op != "cas" || key != "mpp:outcome:" + id) return;
            store.Before = null;
            throw new IOException("Transient write fault");
        };
        await ExpectMpp(mpp.VerifyAsync(proof, args).AsTask(), "in_progress", true);
        var takeover = await mpp.VerifyAsync(proof, args);
        Require(await mpp.RecordAsync(takeover, new() { ["ok"] = true }) &&
            !await mpp.RecordAsync(accepted, new()) && (await mpp.VerifyAsync(proof, args))["recovered"] != null
            && verifier.Calls == 2, "Lost recovery, repeated payment or stale owner write");

        proof = Proof(Mpp.SerializeChallenge(mpp.Issue(args)));
        clock.Advance(TimeSpan.FromSeconds(16));
        await ExpectMpp(mpp.VerifyAsync(proof, args).AsTask(), "expired");
        proof = Proof(Mpp.SerializeChallenge(mpp.Issue(args)));
        store.Before = (op, key, _) =>
        {
            if (op != "add" || !key.StartsWith("mpp:payload:")) return;
            store.Before = null;
            throw new IOException("Preflight fault");
        };
        await ExpectMpp(mpp.VerifyAsync(proof, args).AsTask(), "in_progress");
        Require(verifier.Calls == 2, "Preflight failure dispatched payment");
        store.Before = (op, key, _) =>
        {
            if (op != "set" || !key.StartsWith("mpp:accepted:")) return;
            store.Before = null;
            throw new IOException("Acceptance fault");
        };
        store.After = (op, key, _) =>
        {
            if (op != "add" || !key.StartsWith("mpp:outcome:")) return;
            store.After = null;
            throw new IOException("Lost acknowledgment");
        };
        Require((await mpp.VerifyAsync(proof, args))["claim"] != null && verifier.Calls == 3, "Store loss after acceptance");
        var refused = new Verifier
        {
            OnCall = attempt => attempt == 1 ? throw new MppException("verification_failed") : Task.CompletedTask
        };
        var corrected = new Mpp(store, "shop", "test", [refused], "local");
        raw = Mpp.SerializeChallenge(corrected.Issue(args));
        await ExpectMpp(corrected.VerifyAsync(Proof(raw, "first"), args).AsTask(), "verification_failed");
        Require((await corrected.VerifyAsync(Proof(raw, "second"), args))["claim"] != null && refused.Calls == 2,
            "A definite refusal prevented a corrected proof");
        using var cancel = new CancellationTokenSource();
        store.After = (op, key, _) =>
        {
            if (op != "add" || !key.StartsWith("mpp:payload:")) return;
            store.After = null;
            cancel.Cancel();
        };
        raw = Mpp.SerializeChallenge(corrected.Issue(args));
        await ExpectAbort(corrected.VerifyAsync(Proof(raw), args, token: cancel.Token).AsTask());
        Require(refused.Calls == 2 && (await corrected.VerifyAsync(Proof(raw), args))["claim"] != null,
            "Cancelled preparation charged or left a lock");

        var locked = new Verifier { OnCall = _ => throw new TimeoutException() };
        var other = new Mpp(store, "shop", "test", [locked], "local");
        proof = Proof(Mpp.SerializeChallenge(other.Issue(args)));
        await ExpectMpp(other.VerifyAsync(proof, args).AsTask(), "in_progress");
        await ExpectMpp(other.VerifyAsync(proof, args).AsTask(), "in_progress");
        Require(locked.Calls == 1, "Non-idempotent adapter dispatched a second time");
    }
}
