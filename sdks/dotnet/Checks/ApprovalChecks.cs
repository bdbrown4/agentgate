using AgentGate.Connect;
using Microsoft.AspNetCore.Http;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

internal static partial class GatewayChecks
{
    public static async Task ApprovalChecks()
    {
        Require(default(PolicyEffect) == PolicyEffect.Deny, "Uninitialized rule grants access");
        foreach (var options in new[] { JsonSerializerOptions.Default, JsonSerializerOptions.Web })
        {
            var rules = JsonSerializer.Deserialize<PolicyRule[]>(
                """[{"effect":"deny","tool":"write"},{"effect":"allow","tool":"read","maxUses":1}]""", options)!;
            var policy = new ToolPolicy(rules, PolicyEffect.Deny);
            Require(policy.Decide("write", Shopper).Effect == PolicyEffect.Deny &&
                policy.Authorize("read", Shopper).Consumed && policy.Decide("read", Shopper).Effect == PolicyEffect.Deny &&
                policy.Decide("other", Shopper).Effect == PolicyEffect.Deny, "JSON policy widened access");
            foreach (var raw in new[] { """{"tool":"write"}""", """{"efect":"deny"}""", """{"effect":1}""",
                """{"effect":"other"}""", """{"effect":"allow","toool":"read"}""" })
            {
                try { _ = JsonSerializer.Deserialize<PolicyRule>(raw, options); throw new Exception("Malformed JSON policy applied"); }
                catch (JsonException) { }
            }
        }

        using var store = new ProbeStore();
        bool audited = false, cleanupAfterAudit = false;
        var notified = Signal();
        var gate = new ApprovalGate(store, new(PendingLimit: 1, Require: ["listed"],
            Required: (tool, _) => tool == "matched", CsrfSecret: "test",
            Describe: (_, _) => "Show \u202e text \u200b visibly",
            OnRequest: async _ =>
            {
                await Task.Yield();
                notified.TrySetResult();
                throw new IOException("Local notification failed");
            },
            OnEvent: _ => audited = true,
            AuthenticateApprover: (ctx, _) =>
            {
                var name = ctx.Request.Headers["X-Reviewer"].ToString();
                return ValueTask.FromResult<Principal?>(new Principal(name, name, [], Tenant: name == "other" ? "B" : "A"));
            }));
        var requester = new Principal("requester", "Agent", [], Tenant: "A");
        Require(gate.IsRequired("listed", requester) && gate.IsRequired("matched", requester)
            && !gate.IsRequired("free", requester), "Matcher bypassed tool policy");
        var site = new AgentGateway(new("Approvals", Site, Approvals: gate));
        var args = new JsonObject { ["label"] = "name\u202efile" };
        for (int i = 0; i < 70; i++) args = new() { ["nested"] = args };
        using var cancel = new CancellationTokenSource();
        store.After = (op, key, _) =>
        {
            if (op != "add" || !key.StartsWith("approval-pending:")) return;
            store.After = null;
            cancel.Cancel();
        };
        var pending = await gate.CheckAsync(requester, "listed", args, token: cancel.Token);
        await notified.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var id = (string)pending["id"]!;
        Require(cancel.IsCancellationRequested && (string?)(await gate.CheckAsync(requester, "listed", args))["id"] == id,
            "Abandoned reservation did not finish");
        async Task<DefaultHttpContext> Page(string name, string? csrf = null, string? origin = null, string? fetchSite = null)
        {
            var c = Context("/approvals/" + id, csrf == null ? null : "decision=approve&csrf=" + csrf);
            c.Request.Headers["X-Reviewer"] = name;
            if (origin != null) c.Request.Headers.Origin = origin;
            if (fetchSite != null) c.Request.Headers["Sec-Fetch-Site"] = fetchSite;
            await site.HandleAsync(c);
            return c;
        }

        static string FormToken(string html) => Regex.Match(html, "name=\"csrf\" value=\"([a-zA-Z0-9_-]+)\"").Groups[1].Value;
        var requesterToken = FormToken(Raw(await Page("requester")));
        var review = Raw(await Page("review"));
        var token = FormToken(review);
        Require(review.Contains("\\u202e") && review.Contains("\\u200b") && !review.Contains('\u202e')
            && token.Length > 0 && requesterToken.Length > 0 && token != requesterToken,
            "Deep evidence, hidden characters or review token handling failed");
        Require((await Page("other")).Response.StatusCode == 404 &&
            (await Page("review", requesterToken)).Response.StatusCode == 403 &&
            (await Page("review", token, "https://other.test")).Response.StatusCode == 403 &&
            (await Page("review", token, fetchSite: "cross-site")).Response.StatusCode == 403,
            "Tenant or reviewer binding failed");
        store.Before = (op, key, _) =>
        {
            if (op != "get" || !key.StartsWith("approval-pending:")) return;
            store.Before = null;
            cleanupAfterAudit = audited;
            throw new IOException("Transient cleanup failure");
        };
        var success = await Page("review", token, Site, "same-origin");
        Require(success.Response.StatusCode == 200 && audited && cleanupAfterAudit &&
            (string?)(await gate.CheckAsync(requester, "listed", args))["kind"] == "approved",
            "Saved decision not recoverable after slot cleanup fault");
        store.After = (op, key, _) =>
        {
            if (op != "cas" || !key.StartsWith("approval-pending:")) return;
            store.After = null;
            throw new IOException("Lost acknowledgment");
        };
        try { _ = await gate.CheckAsync(requester, "matched", Obj); }
        catch (IOException) { }
        var next = await gate.CheckAsync(requester, "matched", Obj);
        await gate.DecideAsync((string)next["id"]!, "approve", requester);
        Require((string?)(await gate.CheckAsync(requester, "matched", Obj, independent: true))["kind"] == "pending",
            "A requester could spend their own independent grant");
        try
        {
            _ = Arguments.HashArguments(JsonNode.Parse("""{"id":9007199254740993}"""));
            throw new Exception("Unsafe integer was rounded in approval evidence");
        }
        catch (ArgumentException) { }
        Require(Arguments.HashArguments(JsonNode.Parse("[10.0]")) == Arguments.HashArguments(JsonNode.Parse("[10]")),
            "Ordinary numeric arguments changed identity");
        using var chatStore = new ProbeStore();
        var approval = new ApprovalGate(chatStore, new(Require: ["menu"]));
        var gateway = new AgentGateway(new("Menu", Site, Approvals: approval));
        var choice = await approval.AuthorizeAsync(new(gateway, Context(), requester, 1, default,
            ClientCapabilities: new() { ["elicitation"] = new JsonObject() }),
            new() { ["name"] = "menu" }, new() { ["city"] = "東京", ["dish"] = "Fish & Chips <hot>" },
            new(), modern: true);
        var message = (string)choice!["inputRequests"]!["approval"]!["params"]!["message"]!;
        Require(message.Contains("東京") && message.Contains("Fish & Chips <hot>"), "Unreadable approval arguments");
        Console.WriteLine("PASS approval policy, reservation, reviewer form, evidence, notifier and audit.");
    }
}
