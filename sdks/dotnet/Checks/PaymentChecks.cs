using AgentGate.Connect;
using AgentGate.Connect.Payments;
using System.Text.Json;
using System.Text.Json.Nodes;

internal static partial class GatewayChecks
{
    private static readonly Principal Shopper = new("shopper", "Test", ["payments:pay", "payments:read"]);
    private static readonly Money TeaPrice = new(250, new("USD", 2));

    private static JsonObject Purchase(string key, int price = 250)
    {
        var total = new Money(price, TeaPrice.Format).ToJson();
        // A C# int and a parsed JSON integer denote the same minor amount.
        total["minor"] = price;
        return new()
        {
            ["action"] = "checkout:pay", ["merchant"] = "Shop", ["idempotencyKey"] = key,
            ["tool"] = "buy", ["total"] = total,
            ["items"] = new JsonArray(new JsonObject { ["id"] = "tea", ["quantity"] = 1, ["unit"] = total.DeepClone() })
        };
    }

    private sealed class TestPayment : IPaymentMethod
    {
        public required Func<DispatchInput, CancellationToken, ValueTask<DispatchResult>> Dispatch { get; init; }
        public Func<CancellationToken, ValueTask<PaymentEvidence>> ReadStatus { get; init; } =
            _ => ValueTask.FromResult(new PaymentEvidence("captured", TeaPrice));
        public string HandlerId => "sandbox_token";
        public bool Idempotent => false;
        public AdapterCapabilities Capabilities { get; } = new("sandbox_token", ["1"], ["dispatch", "status"], true);
        public int Count;
        public ValueTask<DispatchResult> DispatchAsync(DispatchInput input, CancellationToken token)
        {
            Interlocked.Increment(ref Count);
            return Dispatch(input, token);
        }
        public ValueTask<PaymentEvidence> StatusAsync(string key, string? reference, CancellationToken token) =>
            ReadStatus(token);
    }

    public static async Task PaymentChecks()
    {
        SpendLimitSettings();
        await InterruptedHold();
        await InterruptedBeforeDispatch();
        await ReservationErrors();
        await ValidateBeforeClaim();
        await CancelDuringReservation();
        await LatePayment();
        await ConcurrentPayments();
        await PaymentAccess();
        await QuoteErrors();
        Console.WriteLine("PASS payment leases, claim recovery, confirmation, contested budgets, approval and replay.");
    }

    private sealed class TestPrices(Exception? failure, bool revision = false) : IPriceResolver
    {
        public ValueTask<Money> PriceAsync(string item, int quantity, CancellationToken token) =>
            failure != null && !revision
                ? ValueTask.FromException<Money>(failure)
                : ValueTask.FromResult(TeaPrice);

        public ValueTask<string> RevisionAsync(CancellationToken token) =>
            failure != null && revision
                ? ValueTask.FromException<string>(failure)
                : ValueTask.FromResult("v1");
    }

    private static async Task QuoteErrors()
    {
        const string outage = "Unable to calculate the price";
        const string refusal = "This item is no longer available";
        using var store = new ProbeStore();
        var provider = new SandboxMethod();
        var catalog = new CatalogPrice(new Dictionary<string, Money>
        {
            ["tea"] = TeaPrice, ["large"] = new Money(Money.MaxMinor, TeaPrice.Format)
        });
        var engine = new PaymentsEngine(store, [provider]);
        foreach (bool debug in new[] { false, true })
        {
            async Task Check(IPriceResolver resolver, string item, int status, string message,
                int quantity = 1, string? method = null)
            {
                var gateway = new AgentGateway(new("Shop", Site, ExposeErrors: debug,
                    Keys: [new("shopper", Scopes: Shopper.Scopes.ToArray())]));
                new PaymentsSurface(engine, "Test", resolver).Mount(gateway);
                var args = new JsonObject { ["item"] = item, ["quantity"] = quantity, ["idempotencyKey"] = "quote" };
                if (method != null) args["method"] = method;
                var pay = Context("/payments/pay", args.ToJsonString());
                var quote = Context("/payments/quote");
                quote.Request.QueryString = new($"?item={item}&quantity={quantity}");
                foreach (var http in method == null ? new[] { quote, pay } : new[] { pay })
                {
                    http.Request.Headers.Authorization = "Bearer shopper";
                    await gateway.HandleAsync(http);
                    Require(http.Response.StatusCode == status && (string?)Json(http)["error"] == message &&
                        !Raw(http).Contains("private"), "Unexpected public pricing error: " + Raw(http));
                }
                if (method != null) return;
                var mcp = Tool("payments__pay", arguments: args);
                mcp.Request.Headers.Authorization = "Bearer shopper";
                await gateway.HandleAsync(mcp);
                var result = Json(mcp)["result"];
                Require((bool?)result?["isError"] == true && (string?)result?["content"]?[0]?["text"] == message &&
                    !Raw(mcp).Contains("private"), "Unexpected MCP pricing error: " + Raw(mcp));
            }
            await Check(catalog, "missing", 400, "Unknown item");
            await Check(catalog, "tea", 400, "Invalid payment method", method: "private-method");
            await Check(catalog, "large", 400, "Amount exceeds maximum", 2);
            await Check(catalog, "tea", 400, "quantity must be an integer 1-1000", 0);
            await Check(new TestPrices(new InvalidQuoteException(refusal)), "tea", 400, refusal);
            await Check(new TestPrices(new ArgumentException("private price source")), "tea", 500, outage);
            await Check(new TestPrices(new ArgumentException("private revision"), true), "tea", 500, outage);
            await Check(new TestPrices(new IOException("private provider")), "tea", 500, outage);
        }
        Require(provider.Dispatches.Length == 0, "A rejected quote reached the provider");
    }

    private static void SpendLimitSettings()
    {
        var web = JsonSerializerOptions.Web;
        using var store = new ProbeStore();
        var limit = JsonSerializer.Deserialize<SpendLimit>("""{"currency":"JPY","decimals":0,"perWindow":0}""", web)!;
        Require(limit == new SpendLimit("JPY", 0, PerWindow: 0), "Zero cap or default window lost");
        var text = JsonSerializer.Serialize(limit);
        Require(!text.Contains("perOperation") && text.Contains("\"perWindow\":0") &&
            JsonSerializer.Deserialize<SpendLimit>(text) == limit, "Omitted cap did not round-trip");
        foreach (var input in new[]
        {
            "null", "[]", "{}", """{"currency":"USD"}""", """{"decimals":2}""",
            """{"currency":"USD","decimals":2,"perWindow":2,"\u0070erWindow":3}""",
            """{"currency":"USD","decimals":2,"perwindow":1}""",
            """{"currency":"USD","decimals":2,"perWindow":"10"}""",
            """{"currency":"USD","decimals":2,"perOperation":null}""",
            """{"currency":"USD","decimals":2,"perWindow":-1}""",
            """{"currency":"USD","decimals":2,"windowSeconds":9000000001}"""
        })
        {
            try { JsonSerializer.Deserialize<SpendLimit>(input, web); throw new Exception("Accepted invalid spend limit"); }
            catch (JsonException) { }
        }
        foreach (var bad in new[] { limit with { PerOperation = -1 }, limit with { PerWindow = -1 },
                     limit with { WindowSeconds = 0 }, limit with { PerWindow = Money.MaxMinor + 1 } })
        {
            try { _ = new SpendBudget(store, [bad]); throw new Exception("Invalid typed budget accepted"); }
            catch (ArgumentException) { }
        }
    }

    private static async Task InterruptedBeforeDispatch()
    {
        foreach (var cancel in new[] { false, true })
        {
            using var store = new ProbeStore();
            using var lifetime = new CancellationTokenSource();
            var provider = new SandboxMethod(allowInProduction: true);
            var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)]);
            var engine = new PaymentsEngine(store, [provider])
            {
                Budget = budget,
                Policy = new ToolPolicy([PolicyRule.AllowOnce("buy")])
            };
            var purchase = Purchase("last-ownership-read");

            // Interrupt the journal read that follows a successful budget hold.
            store.After = (operation, key, value) =>
            {
                if (operation != "cas" || value is not JsonObject row || (string?)row["status"] != "running") return;
                store.After = null;
                store.Before = (verb, requested, _) =>
                {
                    if (verb != "get" || requested != key) return;
                    store.Before = null;
                    if (cancel) lifetime.Cancel();
                    else throw new IOException("interrupted ownership read");
                };
            };
            try
            {
                await engine.PayAsync(Shopper, purchase, lifetime.Token);
                throw new Exception("Missing interruption before payment dispatch");
            }
            catch (OperationCanceledException) when (cancel && lifetime.IsCancellationRequested) { }
            catch (IOException) when (!cancel) { }

            Require(provider.Captures == 0, "Interrupted request reached the provider");
            Require(await budget.WindowTotalAsync("USD") == 0, "An undispatched payment retained a hold");
            var retry = await engine.PayAsync(Shopper, purchase);
            var replay = await engine.PayAsync(Shopper, purchase);
            Require((string?)retry["result"] == "paid" && (string?)replay["result"] == "already-paid" &&
                provider.Captures == 1 && await budget.WindowTotalAsync("USD") == 250,
                "Recovery must settle a single capture");
        }
    }

    private static async Task CancelDuringReservation()
    {
        using var store = new ProbeStore();
        var provider = new SandboxMethod(allowInProduction: true);
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)]);
        var engine = new PaymentsEngine(store, [provider]) { Budget = budget };
        store.After = (_, _, value) =>
        {
            if (value is not JsonObject hold || (string?)hold["state"] != "held") return;
            store.After = null;
            engine.Journal.CancelAsync((string)hold["operationId"]!, Shopper).GetAwaiter().GetResult();
        };
        var result = await engine.PayAsync(Shopper, Purchase("cancel-hold"));
        var id = (string)result["operationId"]!;
        Require((string?)result["result"] == "needs-reconcile" && provider.Captures == 0,
            "Cancelled journal entry reached provider");
        Require(await engine.Journal.StatusAsync(id) == "cancelled" && await budget.WindowTotalAsync("USD") == 0,
            "Cancellation before dispatch changed the journal or left a live hold");
    }

    private static async Task ValidateBeforeClaim()
    {
        using var store = new ProbeStore();
        var provider = new SandboxMethod(allowInProduction: true);
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)]);
        var engine = new PaymentsEngine(store, [provider])
        {
            Budget = budget,
            Policy = new ToolPolicy([PolicyRule.AllowOnce("buy")])
        };
        var purchase = Purchase("bad-description");
        purchase["description"] = new JsonObject();
        try
        {
            await engine.PayAsync(Shopper, purchase);
            throw new Exception("Invalid payment description reached dispatch");
        }
        catch (InvalidOperationException) { }
        Require(provider.Captures == 0 && await budget.WindowTotalAsync("USD") == 0,
            "Invalid dispatch input left a live hold");
        purchase["description"] = "One tea";
        var result = await engine.PayAsync(Shopper, purchase);
        Require((string?)result["result"] == "paid" && provider.Captures == 1,
            "Valid retry did not retain its one-time grant");
    }

    private static async Task ReservationErrors()
    {
        using var store = new ProbeStore();
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)]);
        const string message = "Reservation is missing or already closed";
        try
        {
            await budget.ReleaseAsync("missing");
            throw new Exception("Releasing an absent reservation should fail");
        }
        catch (InvalidOperationException ex) when (ex.Message == message) { }

        // A store can report the same text. Idempotent cleanup must propagate
        // that error because the hold may still be open.
        var failure = new InvalidOperationException(message);
        var provider = new TestPayment
        {
            Dispatch = (_, _) =>
            {
                store.Before = (verb, key, _) =>
                {
                    if (verb != "get" || !key.StartsWith("payments:budget:reservation:", StringComparison.Ordinal)) return;
                    store.Before = null;
                    throw failure;
                };
                return ValueTask.FromResult(new DispatchResult(false, Definitive: true));
            }
        };
        var engine = new PaymentsEngine(store, [provider]) { Budget = budget };
        try
        {
            await engine.PayAsync(Shopper, Purchase("failed-release"));
            throw new Exception("A failed reservation read was mistaken for a closed hold");
        }
        catch (InvalidOperationException ex) when (ex == failure) { }
        Require(provider.Count == 1 && await budget.WindowTotalAsync("USD") == 250,
            "A failed cleanup must leave unconfirmed spend accounted for");
    }

    private static async Task InterruptedHold()
    {
        const string live = "payments:budget:live:USD";
        using var store = new ProbeStore();
        var provider = new SandboxMethod(allowInProduction: true);
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)]);
        var engine = new PaymentsEngine(store, [provider]) { Budget = budget };
        await engine.PayAsync(Shopper, Purchase("first"));
        store.Before = (op, key, value) =>
        {
            if (op != "cas" || key != live) return;
            store.Before = null;
            throw new IOException("interrupted indexing");
        };
        try { await engine.PayAsync(Shopper, Purchase("second")); throw new Exception("Missing interruption"); }
        catch (IOException) { }
        var retry = await engine.PayAsync(Shopper, Purchase("second"));
        Require((string?)retry["result"] == "declined" && ((string)retry["note"]!).Contains("2.50 USD") &&
            provider.Captures == 1 && await budget.WindowTotalAsync("USD") == 250, "Interrupted hold bypassed spend");
        await store.ClearAsync();
        await budget.ReserveAsync("reservation", "user", "id", TeaPrice);
        await budget.ReleaseAsync("reservation");
        Require((string?)(await budget.ReserveAsync("reservation", "user", "id", TeaPrice))["state"] == "held",
            "Released hold was not recreated");
        await store.ClearAsync();
        // Simulate a busy worker owning the same reservation lease.
        var lockKey = "";
        store.After = (op, key, value) =>
        {
            if (op != "set" || !key.StartsWith("payments:engine:terms:")) return;
            store.After = null;
            lockKey = "payments:budget:reservation:" + value!["providerKey"] + ":1:lock";
            store.SetAsync(lockKey, new JsonObject { ["owner"] = "busy" }).GetAwaiter().GetResult();
        };
        try { await engine.PayAsync(Shopper, Purchase("busy")); throw new Exception("Lock contention was hidden"); }
        catch (PaymentBusyException) { }
        await store.DeleteAsync(lockKey);
        Require((string?)(await engine.PayAsync(Shopper, Purchase("busy")))["result"] == "paid", "Busy was a permanent failure");

        await store.ClearAsync();
        var perOp = new SpendBudget(store, [new("USD", 2, PerOperation: 250)]);
        await perOp.ReserveAsync("r", "p", "op", TeaPrice);
        await perOp.SettleAsync("r");
        Require(await store.GetAsync(live) == null && await budget.WindowTotalAsync("USD") == 250,
            "Per-operation budget grew an index or adding a window forgot earlier spend");

        await store.ClearAsync();
        // Losing a lease between writing the hold and checking the window
        // must not let the old owner authorize dispatch or unlock a successor.
        store.After = (op, key, _) =>
        {
            if (op != "add" || key != live) return;
            store.After = null;
            store.SetAsync("payments:budget:reservation:r:lock", new JsonObject { ["owner"] = "successor" }).GetAwaiter().GetResult();
        };
        try { await budget.ReserveAsync("r", "p", "op", TeaPrice); throw new Exception("Old worker retained the hold"); }
        catch (PaymentBusyException) { }
        Require((string?)(await store.GetAsync("payments:budget:reservation:r:lock"))?["owner"] == "successor",
            "Stale release erased the successor");
    }

    private static async Task LatePayment()
    {
        var clock = new ManualClock();
        using var store = new ProbeStore(clock);
        var journal = new OperationJournal(store, clock: clock);
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250)], clock: clock);
        var wait = Signal();
        var readers = 0;
        var provider = new TestPayment
        {
            Dispatch = async (request, token) =>
            {
                await journal.CancelAsync(request.OperationId, Shopper);
                throw new IOException("lost provider answer");
            },
            ReadStatus = async token =>
            {
                if (Interlocked.Increment(ref readers) == 2) wait.TrySetResult();
                await wait.Task.WaitAsync(TimeSpan.FromSeconds(5));
                return new("captured", TeaPrice);
            }
        };
        var engine = new PaymentsEngine(store, [provider]) { Budget = budget, Clock = clock, Journal = journal };
        var result = await engine.PayAsync(Shopper, Purchase("lost"));
        var id = (string)result["operationId"]!;
        Require((string?)result["result"] == "needs-reconcile" && await journal.StatusAsync(id) == "unknown" &&
            !(await journal.RetryAsync(id)).Allowed, "Unknown non-idempotent capture became retryable");
        clock.Advance(TimeSpan.FromMinutes(17));
        Require(await budget.WindowTotalAsync("USD") == 0, "Hold did not expire");
        var both = await Task.WhenAll(engine.ReconcileAsync(id).AsTask(), engine.ReconcileAsync(id).AsTask());
        Require(both.All(r => (string?)r["result"] == "succeeded") && await budget.WindowTotalAsync("USD") == 250 &&
            (string?)(await engine.PayAsync(Shopper, Purchase("extra")))["result"] == "declined" && provider.Count == 1,
            "Concurrent reconciliation lost or duplicated settled spend");
        var pending = (await journal.BeginAsync("test", Obj, Shopper)).Record;
        var pendingId = (string)pending["id"]!;
        await journal.CancelAsync(pendingId);
        try { await journal.MarkUnknownAsync(pendingId); throw new Exception("Cancelled pending operation became unknown"); }
        catch (OperationTransitionException) { }

        await store.ClearAsync();
        await journal.BeginAsync("buy", Obj, Shopper, id);
        await journal.StartAsync(id);
        await store.SetAsync("payments:engine:terms:" + id, new JsonObject
            { ["merchant"] = "Shop", ["total"] = TeaPrice.ToJson(), ["providerKey"] = id, ["method"] = "sandbox_token" });
        Require((string?)(await engine.ReconcileAsync(id))["result"] == "still-unknown" && readers == 2, "Live operation recovered");
        clock.Advance(TimeSpan.FromMinutes(3));
        Require((string?)(await engine.ReconcileAsync(id))["result"] == "succeeded" && readers == 3 && provider.Count == 1,
            "Abandoned claim stalled recovery or repeated dispatch");
    }

    private static async Task ConcurrentPayments()
    {
        using var store = new ProbeStore();
        var provider = new SandboxMethod(allowInProduction: true);
        var budget = new SpendBudget(store, [new("USD", 2, PerWindow: 250 * 60)]);
        var engine = new PaymentsEngine(store, [provider]) { Budget = budget };
        // Recover both a lost claim acknowledgement and an initially
        // unavailable status write without redispatching to a processor.
        var lost = false;
        var outage = false;
        store.After = (op, key, row) =>
        {
            if (op != "cas" || !key.StartsWith("operations:op:") || (string?)row?["status"] != "running") return;
            Require(row?["claimToken"] != null, "Running operation has no owner token");
            store.After = null;
            lost = true;
            throw new IOException("claim acknowledgement lost");
        };
        store.Before = (op, key, row) =>
        {
            if (op != "cas" || !key.StartsWith("operations:op:") || (string?)row?["status"] != "succeeded") return;
            store.Before = null;
            outage = true;
            throw new IOException("status not written");
        };
        var first = await engine.PayAsync(Shopper, Purchase("0"));
        var id = (string)first["receipt"]!["operationId"]!;
        Require(lost && outage && (string?)first["result"] == "paid" && provider.Dispatches.Length == 1 &&
            (await engine.Journal.GetAsync(id))?["claimToken"] == null, "Single claim recovery failed");
        var rest = await Task.WhenAll(Enumerable.Range(1, 59).Select(i => Task.Run(async () =>
            await engine.PayAsync(Shopper, Purchase(i.ToString())))));
        Require(rest.All(r => (string?)r["result"] == "paid") && provider.Captures == 60 &&
            await budget.WindowTotalAsync("USD") == 250 * 60, "Concurrent payments produced a false refusal");
    }

    private static async Task PaymentAccess()
    {
        using var store = new ProbeStore();
        var provider = new SandboxMethod(allowInProduction: true);
        var gate = new ApprovalGate(store, new(Url: id => Site + "/approvals/" + id));
        var policy = new ToolPolicy([PolicyRule.AllowOnce("buy")]);
        var engine = new PaymentsEngine(store, [provider]) { Approvals = gate, Policy = policy };
        var a = await engine.PayAsync(Shopper, Purchase("once"));
        await gate.DecideAsync((string)a["approvalId"]!, "approve", Shopper);
        var b = await engine.PayAsync(Shopper, Purchase("once"));
        Require((string?)b["result"] == "needs-approval" && provider.Captures == 0, "The shopper approved their own payment");
        await gate.DecideAsync((string)b["approvalId"]!, "approve", new("reviewer", "Reviewer", []));
        Require((string?)(await engine.PayAsync(Shopper, Purchase("once")))["result"] == "paid", "Reviewer approval failed");
        policy.Pause();
        Require((string?)(await engine.PayAsync(Shopper, Purchase("once")))["result"] == "already-paid" &&
            (string?)(await engine.PayAsync(Shopper, Purchase("once", 500)))["result"] == "declined" &&
            (string?)(await engine.PayAsync(Shopper, Purchase("new")))["result"] == "declined" && provider.Captures == 1,
            "Policy pause changed a receipt or replayed changed terms");
        try { await engine.PayAsync(Shopper, Purchase(new string('x', 256))); throw new Exception("Oversized key"); }
        catch (ArgumentException) { }

        var gateway = new AgentGateway(new("Shop", Site, Keys: [new("shopper", Scopes: Shopper.Scopes.ToArray())]));
        new PaymentsSurface(new PaymentsEngine(store, [provider]), "Test", new CatalogPrice(
            new Dictionary<string, Money> { ["tea"] = TeaPrice })).Mount(gateway);
        foreach (var path in new[] { "/payments/pay", "/payments/reconcile" })
            foreach (var body in new[] { "{", """{"item":"\ud800","operationId":"\ud800"}""",
                """{"item":"tea","idempotencyKey":"a","idempotencyKey":"b"}""",
                new JsonObject { ["item"] = "tea", ["idempotencyKey"] = new string('x', 256) }.ToJsonString() })
            {
                var bad = Context(path, body);
                bad.Request.Headers.Authorization = "Bearer shopper";
                await gateway.HandleAsync(bad);
                Require(bad.Response.StatusCode == 400, "Invalid payment request was not refused: " + Raw(bad));
            }
        var tool = Tool("payments__pay", arguments: new JsonObject { ["item"] = "tea", ["idempotencyKey"] = new string('x', 255) });
        tool.Request.Headers.Authorization = "Bearer shopper";
        await gateway.HandleAsync(tool);
        Require(((string?)Json(tool)["result"]?["content"]?[0]?["text"])?.Contains("Paid: 2.50 USD") == true &&
            provider.Captures == 2, "Payment tool displayed minor units: " + Raw(tool));
    }
}
